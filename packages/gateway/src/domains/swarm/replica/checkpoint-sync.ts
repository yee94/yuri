import type { Identity } from '../contracts.ts';
import { CHECKPOINT_MAX_BYTES, PART_READ, type PartLease, type PartRequest } from './checkpoint-parts.ts';
import type { ReportDiagnostic } from './diagnostics.ts';
import type { Post, PullPeer } from './pull-round.ts';
import type { SyncHostPort } from './sync-protocol.ts';
import type { FolioCheckpointManifest, ScopeCoverage } from './types.ts';

function validRequest(body: Record<string, unknown>, limit: number): body is Record<string, unknown> & PartRequest {
  return typeof body.checkpointId === 'string' && typeof body.manifestDigest === 'string' &&
    typeof body.partId === 'string' && typeof body.offset === 'number' && Number.isSafeInteger(body.offset) && body.offset >= 0 &&
    typeof body.byteBudget === 'number' && Number.isSafeInteger(body.byteBudget) && body.byteBudget > 0 &&
    body.byteBudget <= limit && body.offset + body.byteBudget <= CHECKPOINT_MAX_BYTES;
}

export function serveCheckpoint(host: SyncHostPort, principal: Identity, path: string, body: Record<string, unknown>): Response {
  const { scope, checkpointId, manifestDigest } = body;
  const api = host.checkpointParts;
  if (!api || body.partRead !== PART_READ || typeof scope !== 'string' || typeof checkpointId !== 'string' ||
      typeof manifestDigest !== 'string' || !host.auth.canPeerAccess(principal, scope, 'read', 'inbound') ||
      !host.auth.canPeerAccess(principal, scope, 'checkpoint', 'inbound')) return Response.json({ type: 'error' }, { status: 403 });
  const manifest = host.store.checkpointManifest(scope, checkpointId, manifestDigest);
  if (!manifest || manifest.policyEpoch !== host.auth.policyEpoch || !host.auth.trustsCheckpoint(scope, manifest.signer) ||
      manifest.requiredBlocks.length || manifest.formatEpoch !== 1) return Response.json({ type: 'gap' }, { status: 409 });
  if (path === '/v1/manifest') return Response.json({ type: 'manifest', manifest, partRead: PART_READ });
  if (!validRequest(body, host.maxBatchBytes)) return Response.json({ type: 'error' }, { status: 400 });
  const data = host.store.checkpointPart(scope, manifestDigest, body.partId);
  if (!data) return Response.json({ type: 'gap' }, { status: 409 });
  try {
    const bytes = api.readCheckpointPart(manifest, body, data);
    return Response.json({ type: 'chunk', checkpointId, manifestDigest, partId: body.partId,
      offset: body.offset, bytes: Buffer.from(bytes).toString('base64') });
  } catch { return Response.json({ type: 'error' }, { status: 400 }); }
}

function permitted(host: SyncHostPort, peer: PullPeer, scope: string): boolean {
  return !host.isPaused() && !peer.signal.aborted && peer.offer.expiresAt > host.now() &&
    peer.offer.metadata.partRead === PART_READ && host.auth.canPeerAccess(peer.peerPrincipal, scope, 'checkpoint', 'outbound') &&
    (host.auth.canPeerAccess(peer.peerPrincipal, scope, 'forward', 'outbound') ||
      host.auth.canPeerAccess(peer.peerPrincipal, scope, 'write', 'outbound'));
}

type Candidate = { peer: PullPeer; coverage: ScopeCoverage };

/** Use the original signed cut, never aggregate blocks from separately signed manifests. */
export async function recoverCheckpoints(host: SyncHostPort, peers: PullPeer[], post: Post, report?: ReportDiagnostic) {
  const api = host.checkpointParts;
  if (!api || !host.installRecovery) return;
  const groups = new Map<string, Candidate[]>();
  for (const peer of peers) for (const coverage of peer.coverage) {
    if (!coverage.checkpointId || !coverage.manifestDigest || !permitted(host, peer, coverage.scope)) continue;
    const group = groups.get(coverage.scope) ?? [];
    group.push({ peer, coverage });
    groups.set(coverage.scope, group);
  }
  let attempt = 0;
  for (const [scope, group] of groups) {
    const have = host.getScopeVector(scope);
    const needed = group.some(({ coverage }) => Object.entries(coverage.applied).some(([actor, end]) => {
      const start = (Object.hasOwn(have, actor) ? have[actor]! : 0) + 1;
      return end >= start && !peers.some(p => p.coverage.some(c => c.scope === scope &&
        c.available?.some(r => r.actor === actor && r.fromInclusive <= start && r.throughInclusive >= start)));
    }));
    if (!needed) continue;
    const epoch = host.auth.policyEpoch;
    const workRef = `checkpoint-${groups.size}-${++attempt}`;
    for (const { peer, coverage } of group) {
      if (!permitted(host, peer, scope) || epoch !== host.auth.policyEpoch) continue;
      const { checkpointId, manifestDigest } = coverage;
      let recovery;
      try {
        const response = await post(peer, '/v1/manifest', { scope, partRead: PART_READ, checkpointId, manifestDigest }, peer.signal);
        const manifest = response.data.manifest as FolioCheckpointManifest;
        if (response.status !== 200 || response.data.type !== 'manifest' || response.data.partRead !== PART_READ ||
            manifest?.scope !== scope || manifest.policyEpoch !== epoch || manifest.formatEpoch !== 1 ||
            manifest.checkpointId !== checkpointId || manifest.requiredBlocks.length || !manifest.parts.length ||
            api.checkpointDigest(manifest) !== manifestDigest || !host.auth.trustsCheckpoint(scope, manifest.signer) ||
            !Object.entries(manifest.cut).some(([actor, seq]) => !Object.hasOwn(have, actor) || seq > have[actor]!)) continue;
        const eligible = (source: PullPeer) => permitted(host, source, scope) &&
          host.auth.canSupplyCheckpoint(source.peerPrincipal, scope, manifest.signer);
        if (!eligible(peer)) continue;
        const providers = new Map<string, PullPeer>();
        for (const candidate of group) {
          if (candidate.coverage.checkpointId !== checkpointId || candidate.coverage.manifestDigest !== manifestDigest) continue;
          const source = candidate.peer;
          if (!eligible(source)) continue;
          providers.set(`s${peers.indexOf(source)}`, source);
        }
        const used = new Set<PullPeer>();
        const budgets = new Map<string, string>();
        try {
          const estimates = host.network.estimate?.([...providers.values()].map(p => p.offer), { goal: 'bulk', direction: 'receive' });
          for (const cost of estimates ?? []) if (cost.sharedBudgetRef) budgets.set(cost.instanceId, cost.sharedBudgetRef);
        } catch { /* Missing local path observations do not exclude authorized sources. */ }
        const guard = () => {
          if (host.auth.policyEpoch !== epoch || !host.auth.trustsCheckpoint(scope, manifest.signer) ||
              !eligible(peer) || [...used].some(source => !eligible(source))) throw new Error('checkpoint_denied');
        };
        guard();
        const cache = host.store.stagedParts(scope, manifestDigest);
        recovery = api.openCheckpointRecovery(manifest, { scope, policyEpoch: epoch, formatEpoch: 1,
          trustedSigners: [manifest.signer], maxBytes: CHECKPOINT_MAX_BYTES, cache });
        const ids = manifest.parts.map(p => p.partId);
        let receivedBytes = 0;
        while (providers.size) {
          guard();
          const busy = new Set<string>();
          const sources: { ref: string; partIds: string[] }[] = [];
          let limit = host.maxBatchBytes;
          for (const [ref, source] of providers) {
            const budget = budgets.get(source.offer.instanceId);
            if (budget && busy.has(budget)) continue;
            if (budget) busy.add(budget);
            const size = source.offer.metadata.maxBatchBytes;
            if (typeof size === 'number' && Number.isSafeInteger(size) && size > 0) limit = Math.min(limit, size);
            sources.push({ ref, partIds: ids });
            if (sources.length === 2) break;
          }
          const batch: PartLease[] = [];
          while (batch.length < 2) {
            const lease = recovery.next(sources, limit);
            if (!lease) break;
            batch.push(lease);
          }
          if (!batch.length) break;
          const deadline = new AbortController();
          const timer = setTimeout(() => deadline.abort(), 30_000);
          try {
            const chunks = await Promise.all(batch.map(async lease => {
              const { sourceRef, ...request } = lease;
              const source = providers.get(sourceRef)!;
              const detail = { workRef, attemptRef: `part-${++attempt}`, sourceRef, sourceDeviceId: source.offer.deviceId };
              if (!eligible(source)) return;
              let streamId: string | undefined;
              try {
                const { status, data } = await post(source, '/v1/wantPart', { ...request, scope, partRead: PART_READ },
                  AbortSignal.any([source.signal, deadline.signal]), id => {
                    streamId = id;
                    report?.({ ...detail, phase: 'route', streamId });
                  });
                if (status !== 200 || data.type !== 'chunk' || data.checkpointId !== checkpointId || data.manifestDigest !== manifestDigest ||
                    data.partId !== lease.partId || data.offset !== lease.offset || typeof data.bytes !== 'string' ||
                    data.bytes.length > 4 * Math.ceil(lease.byteBudget / 3)) return;
                return { bytes: Buffer.from(data.bytes, 'base64'), detail: { ...detail, streamId } };
              } catch { return; }
            }));
            for (const [i, lease] of batch.entries()) {
              const chunk = chunks[i], source = providers.get(lease.sourceRef)!;
              if (!chunk || !eligible(source)) { providers.delete(lease.sourceRef); continue; }
              try { recovery.receive(lease, chunk.bytes); } catch { providers.delete(lease.sourceRef); continue; }
              used.add(source);
              receivedBytes += chunk.bytes.length;
              const verified = cache.get(`${manifestDigest}:${lease.partId}`);
              if (verified) host.store.stagePart(scope, manifestDigest, lease.partId, verified);
              report?.({ ...chunk.detail, phase: 'received', receivedBytes });
            }
          } finally { clearTimeout(timer); }
        }
        const parts = new Map<string, Uint8Array>();
        for (const id of ids) {
          const verified = cache.get(`${manifestDigest}:${id}`);
          if (verified) parts.set(id, verified);
        }
        if (parts.size !== ids.length) continue;
        guard();
        recovery.close();
        recovery = undefined;
        report?.({ phase: 'commit', workRef, receivedBytes });
        await host.installRecovery(manifest, parts, guard);
        report?.({ phase: 'applied', workRef, receivedBytes, missingRanges: 0 });
        await Promise.all([...used].map(async source => {
          if (source.offer.metadata.pullAck !== 1 || !eligible(source) || host.auth.policyEpoch !== epoch) return;
          const ack = await post(source, '/v1/applied', { scope, checkpointId, manifestDigest,
            batchId: `checkpoint:${manifestDigest}`, vector: manifest.cut }, source.signal).catch(() => null);
          if (ack?.status !== 200) report?.({ phase: 'wait', workRef, waitReason: 'upstream_ack', sourceDeviceId: source.offer.deviceId });
        }));
        break;
      } catch {
        // A failed or incompatible baseline leaves the existing durable view and journal authoritative.
        report?.({ phase: 'wait', workRef, waitReason: 'verification' });
      } finally { recovery?.close(); }
    }
  }
}
