import crypto from 'node:crypto';
import os from 'node:os';
import { GatewayHttpError } from '../../../core/errors.ts';
import { isRecord } from '../../../core/values.ts';
import type { FleetSkillCaller } from '../../gui-customization/fleet.ts';
import { isTerminalStatus } from '../../remote-delegation/store.ts';
import type { RemoteDelegationRecord } from '../../remote-delegation/types.ts';
import {
  defaultHostAnnotations,
  formatFleetContext as formatFleetContextXml,
  type AgentHostAccess,
  type FleetHostNode,
} from '../../remote-hosts/fleet-types.ts';
import { HOST_EXEC_LIMITS, runHostExec, type HostExecInput } from '../../remote-hosts/host-exec.ts';
import { runHostFile, validHostFile, type FileTool, type HostFileInput } from '../../remote-hosts/host-files.ts';
import { probeLocalMachineProfile } from '../../remote-hosts/machine-profile.ts';
import type { Network, Offer } from '../contracts.ts';
import { createHostHandler } from './host-handler.ts';
import {
  assertHostAccess,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_PROFILE_TIMEOUT_MS,
  FLEET_HOST_BASE_URL,
  FLEET_OPERATION_ACCESS,
  FLEET_SERVICE,
  hasControlChar,
  isValidId,
  LOCAL_FLEET_CAPABILITIES,
  mapNetworkFailure,
  parseRemoteError,
  profileToFleetNode,
  sanitizeRemoteProfile,
  swarmHostId,
  toExternalFleetSnapshot,
  toExternalListResponse,
  toExternalSelfNode,
} from './protocol.ts';
import { createSwarmDelegationTracker, type TrackedSwarmDelegation } from './tracker.ts';
import type {
  DiscoveredSwarmPeer,
  RemoteHostProfilePayload,
  SwarmFleet,
  SwarmFleetAdapter,
  SwarmFleetOptions,
} from './types.ts';

// Keep routing provenance first so compact transcripts need only the response prefix.
function remoteResult(node: FleetHostNode, result: Record<string, unknown>) {
  const { hostId: _id, hostName: _name, ...fields } = result;
  return { hostId: node.id, hostName: node.name, ...fields };
}

function groupOffersByDevice(
  offers: readonly Offer[],
  self: Network['self'],
  now: () => number,
): Map<string, { readonly instanceId: string; readonly offers: Offer[] }> {
  const current = now();
  const byDevice = new Map<string, Offer[]>();
  for (const offer of offers) {
    if (offer.service !== FLEET_SERVICE) continue;
    if (!isValidId(offer.deviceId) || !isValidId(offer.instanceId)) continue;
    if (offer.expiresAt > 0 && offer.expiresAt <= current) continue;
    if (offer.deviceId === self.deviceId || offer.instanceId === self.instanceId) continue;
    const bucket = byDevice.get(offer.deviceId);
    if (bucket) bucket.push(offer);
    else byDevice.set(offer.deviceId, [offer]);
  }
  const grouped = new Map<string, { readonly instanceId: string; readonly offers: Offer[] }>();
  for (const [deviceId, list] of byDevice) {
    list.sort((a, b) => b.expiresAt - a.expiresAt || b.revision.localeCompare(a.revision) || a.id.localeCompare(b.id));
    // Pin discovery to the freshest Tandem instanceId for each deviceId.
    const latestInstanceId = list[0]!.instanceId;
    grouped.set(deviceId, {
      instanceId: latestInstanceId,
      offers: list.filter((offer) => offer.instanceId === latestInstanceId),
    });
  }
  return grouped;
}

export function createFleet(network: Network, bindings: SwarmFleetOptions = {}): SwarmFleet {
  // Only the device's own profile is advertised. Peer edits stay with the requesting workspace.
  const options: SwarmFleetOptions = !bindings.deviceProfile ? bindings : {
    ...bindings,
    async getSelfProfile() {
      const base = await bindings.getSelfProfile?.() ?? {};
      const local = bindings.deviceProfile?.(network.self.deviceId);
      if (!local) return base;
      const annotations = base.annotations ?? { ...defaultHostAnnotations('self'), agentAccess: 'off' as const };
      return { ...base, name: local.name || base.name, annotations: { ...annotations, description: local.description || annotations.description } };
    },
  };
  const now = options.now ?? Date.now;
  const profileTimeoutMs = options.profileTimeoutMs ?? DEFAULT_PROFILE_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const shutdown = new AbortController();
  let closed = false;

  const tracker = createSwarmDelegationTracker(options.db);
  const followers = new Map<string, { controller: AbortController; done: Promise<void> }>();
  const inflightLaunches = new Map<
    string,
    { readonly callerKey: string; readonly targetKey: string; readonly promise: Promise<RemoteDelegationRecord> }
  >();

  const handle = createHostHandler({
    self: network.self,
    options,
    isClosed: () => closed,
    shutdownSignal: shutdown.signal,
  });

  const publishMetadata: Record<string, unknown> = {
    protocol: 1,
    deviceId: network.self.deviceId,
    instanceId: network.self.instanceId,
    name: options.selfName?.trim() || os.hostname() || network.self.deviceId,
    capabilities: LOCAL_FLEET_CAPABILITIES,
  };

  const unpublish = network.publish(FLEET_SERVICE, publishMetadata, handle);

  const readSelfNode = async (): Promise<FleetHostNode> => {
    const raw = options.getSelfProfile ? await options.getSelfProfile() : undefined;
    const access: AgentHostAccess = options.getSelfAccess
      ? await options.getSelfAccess()
      : (raw?.annotations?.agentAccess ?? 'off');
    const machine = raw?.machine ?? (await probeLocalMachineProfile());
    return toExternalSelfNode(
      network.self,
      { ...raw, machine },
      access,
      options.selfName,
      options.version,
    );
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
    const local = options.deviceProfile?.(profile.deviceId);
    return { ok: true, profile: !local ? profile : {
      ...profile, name: local.name || profile.name,
      annotations: { ...profile.annotations, description: local.description || profile.annotations.description },
    } };
  };

  const discoverSwarmPeers = async (signal?: AbortSignal): Promise<DiscoveredSwarmPeer[]> => {
    if (closed) return [];
    const grouped = groupOffersByDevice(network.list(FLEET_SERVICE), network.self, now);
    const candidates = [...grouped.entries()].map(([deviceId, entry]) => ({
      deviceId,
      instanceId: entry.instanceId,
      offers: entry.offers,
    }));

    const probed = await Promise.allSettled(
      candidates.map(async ({ deviceId, instanceId, offers }) => {
        const result = await fetchPeerProfile(offers, false, signal);
        if (!result.ok) return null;
        const { profile } = result;
        if (profile.annotations.agentAccess === 'off') return null;
        return {
          deviceId,
          instanceId,
          offers,
          node: profileToFleetNode(profile),
        } satisfies DiscoveredSwarmPeer;
      }),
    );

    const peers: DiscoveredSwarmPeer[] = [];
    const seenInstances = new Set<string>([network.self.instanceId]);
    for (const outcome of probed) {
      if (outcome.status !== 'fulfilled' || !outcome.value) continue;
      const peer = outcome.value;
      if (seenInstances.has(peer.instanceId)) continue;
      seenInstances.add(peer.instanceId);
      peers.push(peer);
    }
    return peers;
  };

  type ResolvedTarget =
    | { readonly kind: 'self'; readonly node: FleetHostNode }
    | { readonly kind: 'swarm'; readonly peer: DiscoveredSwarmPeer };

  const resolveHostTarget = async (ref: string, signal?: AbortSignal): Promise<ResolvedTarget> => {
    const needle = ref.trim();
    if (!needle) throw new GatewayHttpError({ status: 400, code: 'validation_error', message: 'Host reference is required' });

    const selfNode = await readSelfNode();
    if (needle.toLowerCase() === 'self') {
      return { kind: 'self', node: selfNode };
    }

    const peers = await discoverSwarmPeers(signal);
    type Candidate =
      | { readonly kind: 'self'; readonly node: FleetHostNode }
      | { readonly kind: 'swarm'; readonly peer: DiscoveredSwarmPeer; readonly node: FleetHostNode };

    const visibleCandidates: Candidate[] = [
      ...(selfNode.annotations.agentAccess !== 'off' ? [{ kind: 'self' as const, node: selfNode }] : []),
      ...peers.map((peer) => ({ kind: 'swarm' as const, peer, node: peer.node })),
    ];

    const lower = needle.toLowerCase();
    const matchTiers = (pool: readonly Candidate[]): Candidate | null => {
      const tiers: Array<(entry: Candidate) => boolean> = [
        (entry) =>
          entry.node.id === needle ||
          (entry.kind === 'swarm' && (entry.peer.deviceId === needle || entry.peer.instanceId === needle)),
        (entry) => entry.node.annotations.alias?.toLowerCase() === lower,
        (entry) => entry.node.name === needle,
      ];
      for (const matches of tiers) {
        const found = pool.filter(matches);
        if (found.length > 1) {
          throw new GatewayHttpError({
            status: 409,
            code: 'host_ambiguous',
            message: `Host reference "${needle}" matches ${found.length} hosts`,
          });
        }
        if (found.length === 1) return found[0]!;
      }
      return null;
    };

    const visibleHit = matchTiers(visibleCandidates);
    if (visibleHit) {
      return visibleHit.kind === 'swarm'
        ? { kind: 'swarm', peer: visibleHit.peer }
        : { kind: 'self', node: visibleHit.node };
    }

    const disabledCandidates: Candidate[] = [
      ...(selfNode.annotations.agentAccess === 'off' ? [{ kind: 'self' as const, node: selfNode }] : []),
    ];
    const disabledHit = matchTiers(disabledCandidates);
    if (disabledHit) {
      throw new GatewayHttpError({
        status: 403,
        code: 'host_access_denied',
        message: `Host "${disabledHit.node.annotations.alias ?? disabledHit.node.name}" is disabled for agent access.`,
      });
    }

    throw new GatewayHttpError({ status: 404, code: 'host_not_found', message: 'Host not found' });
  };

  const listFleet: SwarmFleetAdapter['listFleet'] = async (opts) => {
    if (opts?.host) {
      const target = await resolveHostTarget(opts.host);
      if (target.kind === 'self') {
        assertHostAccess(target.node.annotations.agentAccess, 'read-only', target.node.annotations.alias ?? target.node.name, 'profile');
        const models = options.listLocalModels
          ? [...(await options.listLocalModels(target.node.annotations.defaultWorkdir))]
          : [];
        return {
          host: target.node,
          models,
          defaultModel: target.node.annotations.defaultModel,
        };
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

    const [selfNode, peers] = await Promise.all([
      readSelfNode(),
      discoverSwarmPeers(),
    ]);
    return toExternalListResponse(network.self.instanceId, selfNode, [
      ...peers.map((peer) => peer.node),
    ]);
  };

  const formatFleetContext = async (): Promise<string> => {
    const [selfNode, peers] = await Promise.all([
      readSelfNode(),
      discoverSwarmPeers(),
    ]);
    return formatFleetContextXml(
      toExternalFleetSnapshot(network.self.instanceId, selfNode, peers.map((peer) => peer.node)),
    );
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
    if (target.kind === 'self') {
      assertHostAccess(target.node.annotations.agentAccess, FLEET_OPERATION_ACCESS.get(tool)!, target.node.annotations.alias ?? target.node.name, tool);
      const payload: HostFileInput = {
        ...input,
        host: 'self',
        ...(input.cwd === undefined && target.node.annotations.defaultWorkdir ? { cwd: target.node.annotations.defaultWorkdir } : {}),
      };
      const fileRunner = options.runLocalFile ?? ((t, inp, sig) => runHostFile(t, inp, sig));
      return fileRunner(tool, payload, signal);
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
    return remoteResult(target.peer.node, result);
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
    const payload: Record<string, unknown> = {
      command,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.maxOutputBytes !== undefined ? { maxOutputBytes: input.maxOutputBytes } : {}),
    };
    if (target.kind === 'self') {
      assertHostAccess(target.node.annotations.agentAccess, 'full', target.node.annotations.alias ?? target.node.name, 'exec');
      const execRunner = options.runLocalExec ?? ((inp, sig) => runHostExec(inp as HostExecInput, sig));
      return execRunner(payload as unknown as HostExecInput, signal);
    }
    const result = await requestPeerJson(target.peer.offers, 'exec', payload, signal, 'remote_exec_failed');
    return remoteResult(target.peer.node, result);
  };

  /**
   * Resolves active offers for a Tandem deviceId, strictly pinning to expectedInstanceId when supplied.
   * Rejects with 409 remote_instance_mismatch if the device is online under a different Tandem instanceId.
   */
  const resolveDeviceOffers = (deviceId: string, expectedInstanceId?: string): readonly Offer[] => {
    if (closed) {
      throw new GatewayHttpError({
        status: 503,
        code: 'fleet_closed',
        message: 'Swarm fleet service is closed.',
      });
    }
    const grouped = groupOffersByDevice(network.list(FLEET_SERVICE), network.self, now);
    const entry = grouped.get(deviceId);
    if (!entry || entry.offers.length === 0) {
      throw new GatewayHttpError({
        status: 503,
        code: 'host_unavailable',
        message: `Swarm host "${swarmHostId(deviceId)}" is currently unavailable.`,
      });
    }
    if (expectedInstanceId && entry.instanceId !== expectedInstanceId) {
      throw new GatewayHttpError({
        status: 409,
        code: 'remote_instance_mismatch',
        message: `Swarm host "${swarmHostId(deviceId)}" changed instance (${expectedInstanceId} -> ${entry.instanceId}).`,
      });
    }
    return entry.offers;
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
    const { hostId: _id, hostName: _name, hostAlias: _alias, ...base } = raw as unknown as RemoteDelegationRecord;
    return {
      hostId: meta.hostId,
      hostName: meta.hostName,
      ...base,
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
          const offers = resolveDeviceOffers(current.deviceId, current.instanceId);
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
          if (mapped.status === 403 || mapped.status === 404 || mapped.status === 409) return;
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
      if (tracked) {
        if (tracked.parentKind !== caller.parentKind || tracked.parentId !== caller.parentId) {
          throw new GatewayHttpError({
            status: 403,
            code: 'delegation_forbidden',
            message: 'This delegation belongs to another parent.',
          });
        }
        if (typeof input.host === 'string' && input.host.trim()) {
          const ref = input.host.trim();
          const lowerRef = ref.toLowerCase();
          const matchesTracked =
            ref === tracked.hostId ||
            ref === tracked.deviceId ||
            ref === tracked.instanceId ||
            ref === tracked.hostName ||
            (tracked.hostAlias !== undefined && tracked.hostAlias.toLowerCase() === lowerRef);
          if (!matchesTracked) {
            const resolved = await resolveHostTarget(ref, signal);
            if (resolved.kind !== 'swarm' || resolved.peer.deviceId !== tracked.deviceId) {
              throw new GatewayHttpError({
                status: 400,
                code: 'validation_error',
                message: 'host does not match the delegation being continued.',
              });
            }
          }
        }
        const offers = resolveDeviceOffers(tracked.deviceId, tracked.instanceId);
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

      const localRec = options.localDelegation?.get(delegationId);
      if (localRec && localRec.hostId === 'self') {
        if (localRec.parentKind !== caller.parentKind || localRec.parentId !== caller.parentId) {
          throw new GatewayHttpError({
            status: 403,
            code: 'delegation_forbidden',
            message: 'This delegation belongs to another parent.',
          });
        }
        const selfNode = await readSelfNode();
        assertHostAccess(selfNode.annotations.agentAccess, 'delegate', selfNode.annotations.alias ?? selfNode.name, 'delegate');
        return options.localDelegation!.delegate(
          {
            host: 'self',
            prompt: input.task,
            delegationId,
            ...(input.model !== undefined ? { model: input.model } : {}),
            ...(input.wait ? { wait: input.wait } : {}),
          },
          caller,
          signal,
        );
      }


      throw new GatewayHttpError({
        status: 404,
        code: 'delegation_not_found',
        message: `Delegation ${delegationId} was not found.`,
      });
    }

    const hostRef = typeof input.host === 'string' ? input.host.trim() : '';
    if (!hostRef) {
      throw new GatewayHttpError({ status: 400, code: 'validation_error', message: 'host is required.' });
    }
    const target = await resolveHostTarget(hostRef, signal);

    if (target.kind === 'self') {
      assertHostAccess(target.node.annotations.agentAccess, 'delegate', target.node.annotations.alias ?? target.node.name, 'delegate');
      if (!options.localDelegation) {
        throw new GatewayHttpError({ status: 501, code: 'fleet_unsupported', message: 'Local delegation is unavailable on this host.' });
      }
      let model = caller.model;
      if (!model && input.model === undefined && input.mode !== 'assistant' && options.resolveCallerModel) {
        model = await options.resolveCallerModel(caller, signal);
      }
      return options.localDelegation.delegate(
        {
          host: 'self',
          prompt: input.task,
          mode: input.mode,
          directory: input.directory,
          title: input.title,
          model: input.model,
          assistantId: input.assistantId,
          wait: input.wait,
          launchKey: input.launchKey,
        },
        { ...caller, ...(model ? { model } : {}) },
        signal,
      );
    }


    const rawLaunchKey = typeof input.launchKey === 'string' && input.launchKey.trim() ? input.launchKey.trim() : undefined;
    const callerKey = `${caller.parentKind}:${caller.parentId}`;
    const targetKey = `${target.peer.deviceId}:${target.peer.instanceId}`;
    if (rawLaunchKey) {
      const existing = tracker.findByLaunchKey(rawLaunchKey);
      if (existing) {
        if (existing.parentKind !== caller.parentKind || existing.parentId !== caller.parentId) {
          throw new GatewayHttpError({
            status: 409,
            code: 'launch_key_conflict',
            message: 'launchKey is already used by another caller.',
          });
        }
        if (existing.deviceId !== target.peer.deviceId || existing.instanceId !== target.peer.instanceId) {
          throw new GatewayHttpError({
            status: 409,
            code: 'launch_key_conflict',
            message: 'launchKey is already bound to another target host.',
          });
        }
        if (isTerminalStatus(existing.lastRecord.status)) {
          return existing.lastRecord;
        }
      }
      const inflight = inflightLaunches.get(rawLaunchKey);
      if (inflight) {
        if (inflight.callerKey !== callerKey) {
          throw new GatewayHttpError({
            status: 409,
            code: 'launch_key_conflict',
            message: 'launchKey is already used by another caller.',
          });
        }
        if (inflight.targetKey !== targetKey) {
          throw new GatewayHttpError({
            status: 409,
            code: 'launch_key_conflict',
            message: 'launchKey is already bound to another target host.',
          });
        }
        return inflight.promise;
      }
    }

    const effectiveLaunchKey = rawLaunchKey ? scopedLaunchKey(caller, rawLaunchKey) : `lk_${crypto.randomUUID()}`;

    const executeLaunch = async (): Promise<RemoteDelegationRecord> => {
      let inheritedModel = caller.model;
      if (!inheritedModel && input.model === undefined && input.mode !== 'assistant' && options.resolveCallerModel) {
        inheritedModel = await options.resolveCallerModel(caller, signal);
      }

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
        instanceId: target.peer.instanceId,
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

    const launchPromise = executeLaunch().finally(() => {
      if (rawLaunchKey && inflightLaunches.get(rawLaunchKey)?.promise === launchPromise) {
        inflightLaunches.delete(rawLaunchKey);
      }
    });
    if (rawLaunchKey) {
      inflightLaunches.set(rawLaunchKey, { callerKey, targetKey, promise: launchPromise });
    }
    return launchPromise;
  };

  const getStatus: SwarmFleetAdapter['getStatus'] = async (input, caller) => {
    const delegationId = typeof input.delegationId === 'string' && input.delegationId.trim() ? input.delegationId.trim() : undefined;
    if (delegationId) {
      const tracked = tracker.get(delegationId);
      if (tracked) {
        if (tracked.parentKind !== caller.parentKind || tracked.parentId !== caller.parentId) {
          throw new GatewayHttpError({ status: 404, code: 'delegation_not_found', message: 'Delegation not found' });
        }
        if (closed) {
          return { delegation: tracked.lastRecord };
        }
        const offers = resolveDeviceOffers(tracked.deviceId, tracked.instanceId);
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

      const localRec = options.localDelegation?.get(delegationId);
      if (localRec && localRec.hostId === 'self') {
        if (localRec.parentKind !== caller.parentKind || localRec.parentId !== caller.parentId) {
          throw new GatewayHttpError({ status: 404, code: 'delegation_not_found', message: 'Delegation not found' });
        }
        return { delegation: localRec };
      }


      throw new GatewayHttpError({ status: 404, code: 'delegation_not_found', message: 'Delegation not found' });
    }

    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 20) || 20, 1), 100);
    const localRecords = options.localDelegation
      ? options.localDelegation.list({
          parentKind: caller.parentKind,
          parentId: caller.parentId,
          hostId: 'self',
          limit,
        })
      : [];
    const trackedList = tracker.listForParent(caller.parentKind, caller.parentId, limit);

    const refreshSwarm = closed
      ? Promise.resolve(trackedList.map((item) => item.lastRecord))
      : Promise.all(
          trackedList.map(async (item) => {
            if (isTerminalStatus(item.lastRecord.status)) return item.lastRecord;
            try {
              const offers = resolveDeviceOffers(item.deviceId, item.instanceId);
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

    const swarmRecords = await refreshSwarm;
    const byId = new Map<string, RemoteDelegationRecord>();
    for (const rec of localRecords) byId.set(rec.id, rec);
    for (const rec of swarmRecords) byId.set(rec.id, rec);
    const merged = [...byId.values()]
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
      .slice(0, limit);
    return { delegations: merged };
  };

  const cancel: SwarmFleetAdapter['cancel'] = async (delegationId, caller) => {
    const id = delegationId.trim();
    const tracked = tracker.get(id);
    if (tracked) {
      if (tracked.parentKind !== caller.parentKind || tracked.parentId !== caller.parentId) {
        throw new GatewayHttpError({ status: 404, code: 'delegation_not_found', message: 'Delegation not found' });
      }
      const offers = resolveDeviceOffers(tracked.deviceId, tracked.instanceId);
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
    }

    const localRec = options.localDelegation?.get(id);
    if (localRec && localRec.hostId === 'self') {
      if (localRec.parentKind !== caller.parentKind || localRec.parentId !== caller.parentId) {
        throw new GatewayHttpError({ status: 404, code: 'delegation_not_found', message: 'Delegation not found' });
      }
      return { delegation: await options.localDelegation!.cancel(localRec.id) };
    }


    throw new GatewayHttpError({ status: 404, code: 'delegation_not_found', message: 'Delegation not found' });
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
    inflightLaunches.clear();
  };

  return {
    ...adapter,
    adapter,
    handle,
    close,
  };
}
