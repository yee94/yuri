import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Caller, Network, Offer } from '../contracts.ts';
import { canonical, sha256 } from '../../sessions/shared.ts';
import { filterOffers } from './policy.ts';
import { sealedWriterPage, trimSealedPage, type createBodyPages } from './body-pages.ts';
import type { CatalogStore } from './store.ts';
import type { ReplicaBridge } from './sync.ts';
import type {
  CatalogEnvelope,
  CatalogLocationRow,
  CatalogProjectRow,
  CatalogSessionRow,
  CommandAdmitStatus,
  CommandReceiptRecord,
  CommandKind,
  InstanceRef,
  LocalSessionSource,
  SourceSessionEvent,
} from './types.ts';

const MAX_TEMP_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_PERSISTENT_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const ATTACHMENT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const ATTACHMENT_EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'text/plain': '.txt',
  'application/pdf': '.pdf',
};

export interface SessionOpsDeps {
  readonly store: CatalogStore;
  readonly network: Network;
  readonly selfInstance: InstanceRef;
  readonly deviceName: string;
  readonly spaceId: string;
  readonly dataDir: string;
  readonly now: () => number;
  readonly sessionSource?: LocalSessionSource;
  readonly replicaBridge?: ReplicaBridge | null;
  readonly registerWatchController: (deviceId: string, ctrl: AbortController) => () => void;
  readonly onSessionMutated?: (session: CatalogSessionRow) => Promise<void> | void;
}

export function isLocalWriter(session: CatalogSessionRow, selfInstance: InstanceRef): boolean {
  return (
    !session.readOnly &&
    session.writer.deviceId === selfInstance.deviceId &&
    session.writer.gatewayId === selfInstance.gatewayId
  );
}

export function isLocalInstance(instance: Pick<InstanceRef, 'deviceId' | 'gatewayId'>, selfInstance: InstanceRef): boolean {
  return instance.deviceId === selfInstance.deviceId && instance.gatewayId === selfInstance.gatewayId;
}

async function resolveSessionOffers(
  deps: SessionOpsDeps,
  target: Pick<InstanceRef, 'deviceId' | 'gatewayId'>,
): Promise<readonly Offer[]> {
  const { store, network, spaceId, now } = deps;
  const policyState = store.getPolicyState();
  const find = () =>
    filterOffers({
      offers: network.list('session').filter((o) => o.instanceId !== network.self.instanceId),
      spaceId,
      now: now(),
      targetDeviceId: target.deviceId,
      targetInstanceId: target.gatewayId,
      excludeDeviceIds: policyState.revokedDevices,
    });
  let offers = find();
  if (offers.length === 0 && network.syncService) {
    await network.syncService('session').catch(() => undefined);
    offers = find();
  }
  return offers;
}

function classifyNetworkError(error: unknown): { readonly status: number; readonly code: string; readonly message: string } {
  const rawCode =
    error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : '';
  const message = error instanceof Error ? error.message : 'Remote session request failed';
  if (rawCode === 'denied' || rawCode === 'revoked' || rawCode === 'forbidden') {
    return { status: 403, code: rawCode, message };
  }
  if (rawCode === 'transportFailedBeforeDispatch' || rawCode === 'unavailable' || rawCode === 'cancelled') {
    return { status: 503, code: rawCode, message };
  }
  return { status: 503, code: rawCode || 'transport_error', message };
}

function resolveProjectLocationTarget(
  store: CatalogStore,
  selfInstance: InstanceRef,
  projectId: string,
  locationId?: string,
): {
  readonly project: CatalogProjectRow;
  readonly location: CatalogLocationRow;
  readonly isLocal: boolean;
} | null {
  const project = store.getProject(projectId);
  if (!project || project.locations.length === 0) return null;
  const location = locationId
    ? project.locations.find((loc) => loc.locationId === locationId)
    : project.locations.find((loc) => isLocalInstance(loc.instance, selfInstance)) ?? project.locations[0];
  if (!location) return null;
  return {
    project,
    location,
    isLocal: isLocalInstance(location.instance, selfInstance),
  };
}

function projectRemoteCreatedSessionLocally(store: CatalogStore, raw: unknown): void {
  if (!raw || typeof raw !== 'object') return;
  const s = raw as Partial<CatalogSessionRow>;
  if (
    typeof s.sid !== 'string' ||
    typeof s.projectId !== 'string' ||
    typeof s.locationId !== 'string' ||
    !s.writer ||
    typeof s.writer.deviceId !== 'string' ||
    typeof s.writer.gatewayId !== 'string' ||
    typeof s.writer.runtimeId !== 'string'
  ) {
    return;
  }
  store.upsertSessionLink({
    sid: s.sid,
    projectId: s.projectId,
    locationId: s.locationId,
    parentSid: s.parentSid,
    forkSourceSid: s.forkSourceSid,
    title: typeof s.title === 'string' ? s.title : '',
    sourceDeviceName: s.sourceDeviceName,
    writer: {
      deviceId: s.writer.deviceId,
      gatewayId: s.writer.gatewayId,
      runtimeId: s.writer.runtimeId,
      epoch: typeof s.writer.epoch === 'number' ? s.writer.epoch : 1,
    },
    contentRevision: typeof s.contentRevision === 'number' ? s.contentRevision : 1,
    lastSettledTurn: s.lastSettledTurn,
    activityUpdatedAt: typeof s.activityUpdatedAt === 'number' ? s.activityUpdatedAt : Date.now(),
    createdAt: typeof s.createdAt === 'number' ? s.createdAt : Date.now(),
    updatedAt: typeof s.updatedAt === 'number' ? s.updatedAt : Date.now(),
    archivedAt: typeof s.archivedAt === 'number' ? s.archivedAt : 0,
    partitionScope: s.partitionScope,
    replicaRefs: s.replicaRefs,
    readOnly: false,
  });
}

export async function handleSessionGenerate(deps: SessionOpsDeps, session: CatalogSessionRow, prompt: string,
  accountScope: string, forwarded: boolean, signal: AbortSignal): Promise<Response> {
  const unavailable = () => Response.json({ code: 'session_source_unavailable' }, { status: 503 });
  const { sid, writer } = session;
  if (session.readOnly || deps.store.getPolicyState().revokedDevices.has(writer.deviceId)) return unavailable();
  try {
    if (isLocalWriter(session, deps.selfInstance)) {
      const source = deps.store.getSourceMapBySid(sid);
      if (!source || !deps.sessionSource?.generate) return unavailable();
      const text = await deps.sessionSource.generate(source.nativeSessionId, source.runtimeId, prompt, signal);
      return Response.json({ data: { text } });
    }
    if (forwarded) return unavailable();
    const offers = await resolveSessionOffers(deps, writer);
    if (!offers.length) return unavailable();
    const response = await deps.network.request(offers, new Request('http://yuri.internal/generate', {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal,
      body: JSON.stringify({ sid, prompt, accountScope, deviceId: writer.deviceId, gatewayId: writer.gatewayId, writerEpoch: writer.epoch }),
    }));
    if (!response.ok) return new Response(null, { status: response.status });
    const value = await response.json() as { data?: { text?: unknown } };
    return typeof value.data?.text === 'string' ? Response.json({ data: { text: value.data.text } }) : unavailable();
  } catch { return unavailable(); }
}

export async function handleSessionOpen(
  deps: SessionOpsDeps,
  input: {
    readonly requestId: string;
    readonly sid: string;
    readonly before?: string;
    readonly limit?: number;
    readonly knownContentRevision?: number;
    readonly knownWriterEpoch?: number;
    readonly knownPageDigest?: string;
    readonly localOnly?: boolean;
    readonly prefetch?: boolean;
    readonly allowReplica?: boolean;
    readonly bodyPages?: ReturnType<typeof createBodyPages>;
    readonly sealedOnly?: boolean;
    readonly commandsOnly?: boolean;
    readonly after?: string;
    readonly isRemoteForward?: boolean;
    readonly caller: Caller;
  },
): Promise<{ readonly status: number; readonly body: CatalogEnvelope<Record<string, unknown>> }> {
  const { store, network, selfInstance, now, sessionSource } = deps;
  const session = store.getSession(input.sid);
  if (!session) {
    return {
      status: 404,
      body: {
        requestId: input.requestId,
        servingInstance: selfInstance,
        error: { code: 'not_found', message: `Session '${input.sid}' not found` },
      },
    };
  }

  const localWriter = isLocalWriter(session, selfInstance);
  const sourceMap = localWriter ? store.getSourceMapBySid(session.sid) : null;
  const demand = !localWriter && !input.isRemoteForward && !input.localOnly && !input.commandsOnly && !input.sealedOnly
    ? input.bodyPages : undefined;
  if (!input.prefetch) demand?.visit(session);

  if (input.commandsOnly && sourceMap && sessionSource?.listCommands) {
    const commands = await sessionSource.listCommands(sourceMap.runtimeId, sourceMap.localDirectory, input.caller.signal).catch(() => null);
    if (commands) return { status: 200, body: { requestId: input.requestId, servingInstance: selfInstance,
      data: { sid: session.sid, writerEpoch: session.writer.epoch, commands } } };
  }

  if (!input.localOnly && !input.commandsOnly && localWriter && sourceMap && sessionSource?.loadTranscriptPage) {
    const [pageRes, liveState] = await Promise.all([
      sessionSource.loadTranscriptPage({
        nativeSessionId: sourceMap.nativeSessionId,
        runtimeId: sourceMap.runtimeId,
        before: input.before || undefined,
        limit: input.sealedOnly ? 20 : input.limit,
        signal: input.caller.signal,
      }),
      !input.sealedOnly && !input.before && sessionSource.getLiveState
        ? sessionSource.getLiveState(sourceMap.nativeSessionId, sourceMap.runtimeId,
          store.sessionChildren(session.sid), sourceMap.localDirectory).catch(() => ({
            status: 'unknown' as const,
            updatedAt: now(),
          }))
        : Promise.resolve({ status: 'unknown' as const, updatedAt: now() }),
    ]);

    if (input.sealedOnly) {
      const data = sealedWriterPage(session, input.before ?? '', pageRes.messages, pageRes.next, input.after);
      return { status: data ? 200 : 409, body: { requestId: input.requestId, servingInstance: selfInstance, ...(data && { data }) } };
    }
    const contentRevision = Math.max(pageRes.contentRevision ?? session.contentRevision, session.contentRevision);
    // Streaming updates can change a page before the catalog revision advances.
    const pageDigest = input.before ? undefined : sha256(JSON.stringify(pageRes.messages));
    const legacy = input.knownWriterEpoch === undefined && input.knownPageDigest === undefined;
    const unchanged =
      typeof input.knownContentRevision === 'number' &&
      input.knownContentRevision === contentRevision &&
      (legacy || (input.knownWriterEpoch === session.writer.epoch && input.knownPageDigest === pageDigest)) &&
      !input.before;

    return {
      status: 200,
      body: {
        requestId: input.requestId,
        servingInstance: {
          deviceId: selfInstance.deviceId,
          gatewayId: selfInstance.gatewayId,
          runtimeId: sourceMap.runtimeId,
        },
        revision: store.getCatalogRevision(),
        data: {
          sid: session.sid,
          page: unchanged ? [] : pageRes.messages,
          pageDigest,
          unchanged,
          next: pageRes.next,
          writerEpoch: session.writer.epoch,
          contentRevision,
          eventCut: pageRes.eventCut ?? 0,
          liveState: { ...(liveState ?? { status: 'unknown', updatedAt: now() }),
            title: store.getSession(session.sid)?.title ?? session.title,
            nextPrompt: sessionSource.nextPrompt?.(sourceMap.nativeSessionId) },
          executionAvailable: true,
          readOnly: false,
          ...(session.sourceDeviceName ? { sourceDeviceName: session.sourceDeviceName } : {}),
        },
      },
    };
  }

  // Single-hop forward to the authoritative writer instance (strictly forbidden when already forwarded!)
  if (!localWriter && !input.localOnly && !input.isRemoteForward && input.allowReplica !== true) {
    const offers = await resolveSessionOffers(deps, session.writer);
    if (offers.length > 0) {
      try {
        const req = new Request('http://yuri.internal/open', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            requestId: input.requestId,
            sid: input.sid,
            before: input.before,
            ...(input.commandsOnly && { commandsOnly: true }),
            limit: input.limit,
            knownContentRevision: input.knownContentRevision,
            knownWriterEpoch: input.knownWriterEpoch,
            knownPageDigest: input.knownPageDigest,
            ...(demand && { cachePage: true }),
            allowReplica: false,
          }),
          signal: input.caller.signal,
        });
        const res = await network.request(offers, req);
        if (res.status === 401 || res.status === 403 || res.ok) {
          const parsed = (await res.json()) as CatalogEnvelope<Record<string, unknown>>;
          if (res.ok && demand && parsed.data) {
            await demand.retain(session, input.before ?? '', parsed.data, input.caller.signal, input.prefetch).catch(() => {});
          }
          return { status: res.status, body: parsed };
        }
      } catch (err) {
        const classified = classifyNetworkError(err);
        if (classified.status === 403) {
          return {
            status: 403,
            body: {
              requestId: input.requestId,
              servingInstance: selfInstance,
              error: { code: classified.code, message: classified.message },
            },
          };
        }
        // Writer unreachable -> fall through to verified read-only replica if allowed
      }
    }
  }

  if (input.commandsOnly) return { status: 503, body: { requestId: input.requestId, servingInstance: selfInstance,
    error: { code: 'command_catalog_unavailable', message: 'Command catalog unavailable' } } };
  // Verified read-only replica path: NEVER reports liveState!
  if (input.bodyPages && session.lastSettledTurn) {
    const before = input.before ?? '';
    let data = input.bodyPages.read(session, before);
    if ((!data || (!before && data.seal !== session.lastSettledTurn)) && !input.localOnly && !input.prefetch && !input.isRemoteForward && !input.sealedOnly) {
      await input.bodyPages.fill(session, before);
      if (!input.caller.signal.aborted) {
        const refreshed = store.getSession(session.sid);
        if (refreshed) data = input.bodyPages.read(refreshed, before);
      }
    }
    if (data && (!input.sealedOnly || data.seal === session.lastSettledTurn)) {
      if (!input.sealedOnly && !before && (input.localOnly || input.limit !== undefined)) {
        // One replicated increment can be a single reply. Include its locally verified
        // predecessors for the first screen without fetching a gap or changing wire pages.
        let { page, next } = data;
        const seen = new Set<string>();
        const limit = Math.max(1, Math.min(20, input.limit ?? 20));
        while (next && page.length < limit && !seen.has(next)) {
          seen.add(next);
          const older = input.bodyPages.read(session, next);
          if (!older) break;
          page = [...older.page, ...page];
          next = older.next;
        }
        return { status: 200, body: { requestId: input.requestId, servingInstance: selfInstance,
          data: { sid: session.sid, writerEpoch: data.writerEpoch, contentRevision: data.contentRevision,
            readOnly: true, executionAvailable: false, eventCut: null, page, next, bodyCoverage: data.bodyCoverage } } };
      }
      return { status: 200, body: { requestId: input.requestId, servingInstance: selfInstance,
        data: input.sealedOnly ? trimSealedPage(data, input.after) : data } };
    }
  }
  const replica = input.before || input.sealedOnly ? null : store.getVerifiedReplica(session.sid);
  if (replica) {
    const complete = session.lastSettledTurn ? replica.coveredThroughTurn === session.lastSettledTurn
      : replica.coveredRevision >= session.contentRevision;
    return {
      status: 200,
      body: {
        requestId: input.requestId,
        servingInstance: selfInstance,
        revision: store.getCatalogRevision(),
        data: {
          sid: session.sid,
          page: replica.chunks,
          next: null,
          writerEpoch: replica.writerEpoch,
          contentRevision: replica.coveredRevision,
          eventCut: null,
          readOnly: true,
          executionAvailable: false,
          bodyCoverage: {
            writerEpoch: replica.writerEpoch, coveredThroughTurn: replica.coveredThroughTurn,
            targetTurn: session.lastSettledTurn, complete, waiting: !complete,
          },
          replicaCoverage: {
            coveredRevision: replica.coveredRevision,
            ...(replica.coveredThroughTurn ? { coveredThroughTurn: replica.coveredThroughTurn } : {}),
            manifestDigest: replica.manifestDigest,
          },
          ...(session.sourceDeviceName ? { sourceDeviceName: session.sourceDeviceName } : {}),
        },
      },
    };
  }

  return {
    status: 503,
    body: {
      requestId: input.requestId,
      servingInstance: selfInstance,
      error: {
        code: 'session_source_unavailable',
        message: 'Session source is offline and no verified read-only replica is available',
        details: { executionAvailable: false, bodyCoverage: { writerEpoch: session.writer.epoch,
          targetTurn: session.lastSettledTurn, missingBefore: input.before ?? '', waiting: true, complete: false } },
      },
    },
  };
}

export async function handleSessionWatch(
  deps: SessionOpsDeps,
  input: {
    readonly requestId: string;
    readonly sid: string;
    readonly writerEpoch?: number;
    readonly afterEvent?: number;
    readonly isRemoteForward?: boolean;
    readonly caller: Caller;
  },
): Promise<Response> {
  const { store, network, selfInstance, sessionSource, registerWatchController } = deps;
  const session = store.getSession(input.sid);
  if (!session) {
    return Response.json(
      {
        requestId: input.requestId,
        servingInstance: selfInstance,
        error: { code: 'not_found', message: `Session '${input.sid}' not found` },
      },
      { status: 404 },
    );
  }

  if (!isLocalWriter(session, selfInstance)) {
    // STRICT NO-3RD-HOP: remote requests arriving on a non-writer instance must never forward further!
    if (input.isRemoteForward || session.readOnly) {
      return Response.json(
        {
          requestId: input.requestId,
          servingInstance: selfInstance,
          error: {
            code: 'read_only_instance',
            message: 'Read-only or non-writer instances cannot serve live session streams',
          },
        },
        { status: 409 },
      );
    }

    const offers = await resolveSessionOffers(deps, session.writer);
    if (offers.length === 0) {
      return Response.json(
        {
          requestId: input.requestId,
          servingInstance: selfInstance,
          error: {
            code: 'session_source_unavailable',
            message: 'Session writer instance is currently offline',
            details: { readOnlyReplicaAvailable: Boolean(store.getVerifiedReplica(session.sid)) },
          },
        },
        { status: 503 },
      );
    }

    try {
      const fwdReq = new Request('http://yuri.internal/watch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: input.requestId,
          sid: input.sid,
          ...(typeof input.writerEpoch === 'number' ? { writerEpoch: input.writerEpoch } : {}),
          ...(typeof input.afterEvent === 'number' ? { afterEvent: input.afterEvent } : {}),
        }),
        signal: input.caller.signal,
      });
      return await network.request(offers, fwdReq);
    } catch (err) {
      const classified = classifyNetworkError(err);
      return Response.json(
        {
          requestId: input.requestId,
          servingInstance: selfInstance,
          error: { code: classified.code, message: classified.message },
        },
        { status: classified.status },
      );
    }
  }

  if (typeof input.writerEpoch === 'number' && input.writerEpoch !== session.writer.epoch) {
    return Response.json(
      {
        requestId: input.requestId,
        servingInstance: selfInstance,
        error: {
          code: 'writer_epoch_mismatch',
          message: `Expected writerEpoch ${session.writer.epoch}, got ${input.writerEpoch}`,
          details: { currentWriterEpoch: session.writer.epoch },
        },
      },
      { status: 409 },
    );
  }

  const sourceMap = store.getSourceMapBySid(session.sid);
  if (!sourceMap || !sessionSource?.subscribeSessionEvents) {
    return Response.json(
      {
        requestId: input.requestId,
        servingInstance: selfInstance,
        error: { code: 'watch_unavailable', message: 'Session event source is not configured' },
      },
      { status: 501 },
    );
  }

  const watchCtrl = new AbortController();
  const unregister = registerWatchController(input.caller.principal.deviceId, watchCtrl);
  const onCallerAbort = () => watchCtrl.abort('caller_aborted');
  input.caller.signal.addEventListener('abort', onCallerAbort, { once: true });

  const expectedEpoch = session.writer.epoch;
  const sourceKey = `${session.writer.gatewayId}:${session.writer.runtimeId}`;
  const seenSeqs = new Set<string>();
  const encoder = new TextEncoder();

  let unsubscribeSource: (() => void) | null = null;
  let cleanup = () => {};

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (eventName: string, data: unknown) => {
        if (watchCtrl.signal.aborted) return;
        try {
          controller.enqueue(encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          // stream closed
        }
      };

      cleanup = () => {
        cleanup = () => {};
        unsubscribeSource?.();
        unsubscribeSource = null;
        unregister();
        input.caller.signal.removeEventListener('abort', onCallerAbort);
        try {
          controller.close();
        } catch {
          // already closed
        }
      };

      watchCtrl.signal.addEventListener('abort', cleanup, { once: true });

      // Buffer live events until initial cut/snapshot reconciliation finishes if source lacks atomic cut
      let buffering = true;
      const buffered: SourceSessionEvent[] = [];

      const emitEvent = (ev: SourceSessionEvent) => {
        if (watchCtrl.signal.aborted) return;
        const latestSession = store.getSession(session.sid, true);
        if (!latestSession || latestSession.writer.epoch !== expectedEpoch) {
          send('epoch_changed', {
            sid: session.sid,
            previousEpoch: expectedEpoch,
            currentEpoch: latestSession?.writer.epoch ?? null,
            liveState: { status: 'unknown' },
          });
          cleanup();
          return;
        }
        if (typeof ev.writerEpoch === 'number' && ev.writerEpoch !== expectedEpoch) {
          return;
        }
        const dedupKey = `${sourceKey}:${expectedEpoch}:${ev.seq}`;
        if (seenSeqs.has(dedupKey)) return;
        seenSeqs.add(dedupKey);
        if (seenSeqs.size > 4096) {
          const oldest = seenSeqs.values().next().value;
          if (oldest) seenSeqs.delete(oldest);
        }
        send('session_event', {
          sid: session.sid,
          writerEpoch: expectedEpoch,
          source: sourceKey,
          seq: ev.seq,
          type: ev.type,
          timestamp: ev.timestamp,
          ...(ev.type === 'yuri:session-next-prompt-changed'
            ? { properties: { nextPrompt: sessionSource.nextPrompt?.(sourceMap.nativeSessionId) ?? '' } }
            : ev.properties ? { properties: ev.properties } : {}),
        });
      };

      try {
        const sub = await sessionSource.subscribeSessionEvents!({
          child: id => store.sessionChildren(session.sid, id)[0],
          nativeSessionId: sourceMap.nativeSessionId,
          runtimeId: sourceMap.runtimeId,
          afterSeq: input.afterEvent,
          onEvent(ev) {
            if (buffering) buffered.push(ev);
            else emitEvent(ev);
          },
        });
        unsubscribeSource = sub.unsubscribe;

        if (
          typeof input.afterEvent === 'number' &&
          typeof sub.earliestSeq === 'number' &&
          input.afterEvent < sub.earliestSeq
        ) {
          send('tail_resync', {
            sid: session.sid,
            writerEpoch: expectedEpoch,
            afterEvent: input.afterEvent,
            earliestSeq: sub.earliestSeq,
            eventCut: sub.eventCut,
            reason: 'cursor_expired',
          });
        } else {
          // If source cannot provide an atomic eventCut (null), buffer -> snapshot -> replay deduped
          if (sub.eventCut === null && sessionSource.loadTranscriptPage) {
            const snap = await sessionSource.loadTranscriptPage({
              nativeSessionId: sourceMap.nativeSessionId,
              runtimeId: sourceMap.runtimeId,
              signal: watchCtrl.signal,
            });
            send('snapshot', {
              sid: session.sid,
              writerEpoch: expectedEpoch,
              page: snap.messages,
              contentRevision: snap.contentRevision ?? session.contentRevision,
            });
          } else {
            send('ready', {
              nextPrompt: sessionSource.nextPrompt?.(sourceMap.nativeSessionId),
              sid: session.sid,
              writerEpoch: expectedEpoch,
              eventCut: sub.eventCut ?? 0,
            });
          }
        }

        buffering = false;
        for (const ev of buffered.splice(0)) {
          emitEvent(ev);
        }
      } catch (err) {
        send('error', {
          code: 'watch_failed',
          message: err instanceof Error ? err.message : 'Session watch failed',
          liveState: { status: 'unknown' },
        });
        cleanup();
      }
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
    },
  });
}

// Per-session serial queue ensuring commands on the same sid are admitted strictly one by one
const sessionLocks = new Map<string, Promise<void>>();

async function withSessionSerialLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = sessionLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate);
  sessionLocks.set(lockKey, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (sessionLocks.get(lockKey) === chained) {
      sessionLocks.delete(lockKey);
    }
  }
}

function repeatedCommandStatus(receipt: CommandReceiptRecord): CommandAdmitStatus {
  if (receipt.status === 'pending' || receipt.status === 'unknown') return 'pending';
  return receipt.status === 'rejected' ? 'rejected' : 'duplicate';
}

export async function handleSessionCommand(
  deps: SessionOpsDeps,
  input: {
    readonly requestId: string;
    readonly sid?: string;
    readonly projectId?: string;
    readonly locationId?: string;
    readonly commandId: string;
    readonly writerEpoch?: number;
    readonly kind: CommandKind;
    readonly inputId?: string;
    readonly pendingId?: string;
    readonly expectedRevision?: number;
    readonly body: Record<string, unknown>;
    readonly isRemoteForward?: boolean;
    readonly caller: Caller;
  },
): Promise<{ readonly status: number; readonly body: CatalogEnvelope<Record<string, unknown>> }> {
  const { store, network, selfInstance, deviceName, now, sessionSource } = deps;
  const scopeKind: 'session' | 'project' = input.kind === 'create' && !input.sid ? 'project' : 'session';
  const resourceId = scopeKind === 'project' ? input.projectId ?? '' : input.sid ?? '';

  if (!resourceId || !input.commandId) {
    return {
      status: 400,
      body: {
        requestId: input.requestId,
        servingInstance: selfInstance,
        error: { code: 'validation_error', message: 'sid (or projectId) and commandId are required' },
      },
    };
  }

  const canonicalPayload = canonical({
    kind: input.kind,
    pendingId: input.pendingId ?? null,
    locationId: input.locationId ?? null,
    body: input.body,
  });
  const requestDigest = sha256(canonicalPayload ?? JSON.stringify({ kind: input.kind, body: input.body }));
  const prefix = input.kind === 'create' ? 'ses_' : 'msg_';
  const requestedId = input.kind === 'create' && typeof input.body.id === 'string' ? input.body.id : input.inputId?.trim();
  const nativeInputId = requestedId?.startsWith(prefix) ? requestedId :
    `${prefix}${sha256(`${deps.spaceId}:${scopeKind}:${resourceId}:${input.commandId}`).slice(0, 26)}`;
  const key = { scopeKind, resourceId, commandId: input.commandId } as const;
  const reserveForward = (target: InstanceRef, writerEpoch: number) => {
    const reserved = store.reserveCommandReceipt({ ...key, target, writerEpoch, requestDigest, nativeInputId, kind: input.kind });
    if (reserved.outcome === 'reserved') return null;
    const receipt = reserved.receipt!;
    const status = reserved.outcome === 'conflict' ? 'conflict' : repeatedCommandStatus(receipt);
    return { status: status === 'conflict' ? 409 : status === 'pending' ? 202 : 200, body: {
      requestId: input.requestId, servingInstance: selfInstance,
      data: { status, receipt, nativeInputId: receipt.nativeInputId },
    } };
  };
  const recordForward = (res: Response, parsed: CatalogEnvelope<Record<string, unknown>>) => {
    const status = parsed.data?.status;
    if (status === 'admitted' || status === 'duplicate') {
      const receipt = parsed.data?.receipt as Partial<CommandReceiptRecord> | undefined;
      if (receipt && (receipt.commandId !== input.commandId || receipt.resourceId !== resourceId ||
          receipt.status === 'pending' || receipt.status === 'unknown' || receipt.status === 'rejected')) {
        throw new Error('delivery_unknown');
      }
      store.updateCommandReceipt({ ...key, status: receipt?.status === 'completed' ? 'completed' : 'accepted',
        ...(scopeKind === 'project' && { result: receipt?.result }) });
    } else if (status === 'rejected' || status === 'conflict' || (res.status >= 400 && res.status < 500 && res.status !== 408)) {
      store.updateCommandReceipt({ ...key, status: 'rejected' });
    }
  };

  if (!input.isRemoteForward) {
    const prior = store.getCommandReceipt(scopeKind, resourceId, input.commandId);
    if (prior && !isLocalInstance(prior.target, selfInstance)) {
      const previous = reserveForward(prior.target, prior.writerEpoch);
      if (previous) return previous;
    }
  }

  // ---- Project-scoped create: route single-hop to non-local target location if needed ----
  if (scopeKind === 'project') {
    const targetBinding = resolveProjectLocationTarget(store, selfInstance, resourceId, input.locationId);
    if (input.locationId && !targetBinding) {
      return {
        status: 404,
        body: {
          requestId: input.requestId,
          servingInstance: selfInstance,
          error: { code: 'location_not_found', message: `Location '${input.locationId}' not found on project '${resourceId}'` },
        },
      };
    }

    if (targetBinding && !targetBinding.isLocal) {
      // STRICT NO-3RD-HOP!
      if (input.isRemoteForward) {
        return {
          status: 409,
          body: {
            requestId: input.requestId,
            servingInstance: selfInstance,
            data: { status: 'rejected' satisfies CommandAdmitStatus },
            error: {
              code: 'read_only_instance',
              message: 'Target project location is owned by another instance; third-hop forwarding is forbidden',
            },
          },
        };
      }

      const offers = await resolveSessionOffers(deps, targetBinding.location.instance);
      if (offers.length === 0) {
        return {
          status: 503,
          body: {
            requestId: input.requestId,
            servingInstance: selfInstance,
            error: { code: 'writer_unreachable', message: 'Target project host is currently offline' },
          },
        };
      }

      const previous = reserveForward(targetBinding.location.instance, 1);
      if (previous) return previous;
      try {
        const fwdReq = new Request('http://yuri.internal/command', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            requestId: input.requestId,
            projectId: resourceId,
            locationId: targetBinding.location.locationId,
            commandId: input.commandId,
            kind: 'create',
            ...(input.inputId ? { inputId: input.inputId } : {}),
            body: input.body,
          }),
          signal: input.caller.signal,
        });
        const res = await network.request(offers, fwdReq);
        const parsed = (await res.json().catch(() => ({}))) as CatalogEnvelope<Record<string, unknown>>;
        recordForward(res, parsed);
        if (res.ok && parsed.data?.session) {
          projectRemoteCreatedSessionLocally(store, parsed.data.session);
        }
        return { status: res.status, body: parsed };
      } catch (err) {
        const classified = classifyNetworkError(err);
        if (classified.status === 403 || classified.code === 'transportFailedBeforeDispatch' || classified.code === 'unavailable') {
          return {
            status: classified.status,
            body: {
              requestId: input.requestId,
              servingInstance: selfInstance,
              error: { code: classified.code, message: classified.message },
            },
          };
        }
        return {
          status: 202,
          body: {
            requestId: input.requestId,
            servingInstance: selfInstance,
            data: {
              status: 'pending' satisfies CommandAdmitStatus,
              note: 'delivery_uncertain_reconcile_required',
            },
          },
        };
      }
    }
  }

  // ---- Session-scoped command: route single-hop to non-local authoritative writer ----
  if (scopeKind === 'session') {
    const existingSession = store.getSession(resourceId);
    if (existingSession && !isLocalWriter(existingSession, selfInstance)) {
      // STRICT NO-3RD-HOP & read-only guard
      if (input.isRemoteForward || existingSession.readOnly) {
        return {
          status: 409,
          body: {
            requestId: input.requestId,
            servingInstance: selfInstance,
            data: { status: 'rejected' satisfies CommandAdmitStatus },
            error: {
              code: 'read_only_instance',
              message: 'Read-only or non-writer instance cannot accept live commands',
            },
          },
        };
      }

      const offers = await resolveSessionOffers(deps, existingSession.writer);
      if (offers.length === 0) {
        // Offline writer with local verified replica -> 409 read_only_instance; otherwise 503 writer_unreachable
        const hasLocalReplica = existingSession.hasReplica;
        return {
          status: hasLocalReplica ? 409 : 503,
          body: {
            requestId: input.requestId,
            servingInstance: selfInstance,
            data: { status: 'rejected' satisfies CommandAdmitStatus },
            error: {
              code: hasLocalReplica ? 'read_only_instance' : 'writer_unreachable',
              message: hasLocalReplica
                ? 'Writer instance is offline; only a read-only replica is available locally'
                : 'Writer instance is currently offline',
            },
          },
        };
      }

      const previous = reserveForward(existingSession.writer, existingSession.writer.epoch);
      if (previous) return previous;
      try {
        const fwdReq = new Request('http://yuri.internal/command', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            requestId: input.requestId,
            sid: input.sid,
            commandId: input.commandId,
            writerEpoch: input.writerEpoch ?? existingSession.writer.epoch,
            kind: input.kind,
            ...(input.inputId ? { inputId: input.inputId } : {}),
            ...(input.pendingId ? { pendingId: input.pendingId } : {}),
            ...(typeof input.expectedRevision === 'number' ? { expectedRevision: input.expectedRevision } : {}),
            body: input.body,
          }),
          signal: input.caller.signal,
        });
        const res = await network.request(offers, fwdReq);
        const parsed = (await res.json().catch(() => ({}))) as CatalogEnvelope<Record<string, unknown>>;
        recordForward(res, parsed);
        return { status: res.status, body: parsed };
      } catch (err) {
        const classified = classifyNetworkError(err);
        if (classified.status === 403 || classified.code === 'transportFailedBeforeDispatch' || classified.code === 'unavailable') {
          return {
            status: classified.status,
            body: {
              requestId: input.requestId,
              servingInstance: selfInstance,
              error: { code: classified.code, message: classified.message },
            },
          };
        }
        return {
          status: 202,
          body: {
            requestId: input.requestId,
            servingInstance: selfInstance,
            data: {
              status: 'pending' satisfies CommandAdmitStatus,
              note: 'delivery_uncertain_reconcile_required',
            },
          },
        };
      }
    }
  }

  return withSessionSerialLock(`${deps.spaceId}:${scopeKind}:${resourceId}`, async () => {
    let writerEpoch = input.writerEpoch ?? 1;
    const sourceMap = scopeKind === 'session' ? store.getSourceMapBySid(resourceId) : null;
    const session = scopeKind === 'session' ? store.getSession(resourceId) : null;
    const localProjectBinding =
      scopeKind === 'project' ? resolveProjectLocationTarget(store, selfInstance, resourceId, input.locationId) : null;

    if (scopeKind === 'session') {
      if (!session) {
        return {
          status: 404,
          body: {
            requestId: input.requestId,
            servingInstance: selfInstance,
            error: { code: 'not_found', message: `Session '${resourceId}' not found` },
          },
        };
      }
      if (!isLocalWriter(session, selfInstance)) {
        return {
          status: 409,
          body: {
            requestId: input.requestId,
            servingInstance: selfInstance,
            data: { status: 'rejected' satisfies CommandAdmitStatus },
            error: {
              code: 'read_only_instance',
              message: 'Read-only or non-writer instance cannot accept live commands',
            },
          },
        };
      }
      const handover = store.getHandover(session.sid, session.writer.epoch);
      if (handover && (handover.state === 'frozen' || handover.state === 'retired')) {
        return {
          status: 409,
          body: {
            requestId: input.requestId,
            servingInstance: selfInstance,
            data: { status: 'rejected' satisfies CommandAdmitStatus },
            error: {
              code: handover.state === 'retired' ? 'writer_retired' : 'session_frozen',
              message: `Session writer epoch ${session.writer.epoch} is ${handover.state}`,
            },
          },
        };
      }
      if (typeof input.writerEpoch === 'number' && input.writerEpoch !== session.writer.epoch) {
        return {
          status: 409,
          body: {
            requestId: input.requestId,
            servingInstance: selfInstance,
            data: { status: 'rejected' satisfies CommandAdmitStatus },
            error: {
              code: 'writer_epoch_mismatch',
              message: `Expected writerEpoch ${session.writer.epoch}, received ${input.writerEpoch}`,
              details: { currentWriterEpoch: session.writer.epoch },
            },
          },
        };
      }
      if (typeof input.expectedRevision === 'number' && input.expectedRevision !== session.contentRevision) {
        return {
          status: 409,
          body: {
            requestId: input.requestId,
            servingInstance: selfInstance,
            data: { status: 'conflict' satisfies CommandAdmitStatus },
            error: {
              code: 'revision_conflict',
              message: `Expected contentRevision ${input.expectedRevision}, current is ${session.contentRevision}`,
            },
          },
        };
      }
      writerEpoch = session.writer.epoch;
    }

    const targetRuntimeId =
      sourceMap?.runtimeId ?? localProjectBinding?.location.instance.runtimeId ?? selfInstance.runtimeId;
    const localDirectory =
      sourceMap?.localDirectory ||
      localProjectBinding?.location.workspaceRef ||
      (typeof input.body.directory === 'string' ? input.body.directory : '');

    // Reserve durable pending intent BEFORE touching native engine!
    const reserved = store.reserveCommandReceipt({
      scopeKind,
      resourceId,
      commandId: input.commandId,
      target: {
        deviceId: selfInstance.deviceId,
        gatewayId: selfInstance.gatewayId,
        runtimeId: targetRuntimeId,
      },
      requestDigest,
      nativeInputId,
      writerEpoch,
      kind: input.kind,
      pendingId: input.pendingId,
    });

    if (reserved.outcome === 'duplicate') {
      const status = repeatedCommandStatus(reserved.receipt!);
      const existingResult = reserved.receipt?.result;
      const existingSid = typeof existingResult?.sid === 'string' ? existingResult.sid : undefined;
      const existingCreatedSession = existingSid ? store.getSession(existingSid, true) : undefined;
      return {
        status: status === 'pending' ? 202 : 200,
        body: {
          requestId: input.requestId,
          servingInstance: selfInstance,
          revision: store.getCatalogRevision(),
          data: {
            status,
            nativeInputId: reserved.receipt!.nativeInputId,
            receipt: reserved.receipt,
            ...(existingSid ? { sid: existingSid } : {}),
            ...(existingCreatedSession ? { session: existingCreatedSession } : {}),
          },
        },
      };
    }

    if (reserved.outcome === 'conflict') {
      return {
        status: 409,
        body: {
          requestId: input.requestId,
          servingInstance: selfInstance,
          data: {
            status: 'conflict' satisfies CommandAdmitStatus,
            reason: reserved.reason,
            receipt: reserved.receipt,
          },
          error: {
            code: reserved.reason ?? 'command_conflict',
            message: 'Command conflicts with an already recorded command or pending decision',
          },
        },
      };
    }

    if (!sessionSource?.dispatchCommand) {
      const rejectedReceipt = store.updateCommandReceipt({
        scopeKind,
        resourceId,
        commandId: input.commandId,
        status: 'rejected',
        errorCode: 'dispatch_unavailable',
      });
      return {
        status: 501,
        body: {
          requestId: input.requestId,
          servingInstance: selfInstance,
          data: { status: 'rejected' satisfies CommandAdmitStatus, receipt: rejectedReceipt },
          error: { code: 'dispatch_unavailable', message: 'Native command dispatcher is not configured' },
        },
      };
    }

    try {
      const dispatchRes = await sessionSource.dispatchCommand({
        sid: resourceId,
        nativeSessionId: sourceMap?.nativeSessionId ?? resourceId,
        runtimeId: targetRuntimeId,
        localDirectory,
        commandId: input.commandId,
        nativeInputId,
        kind: input.kind,
        pendingId: input.pendingId,
        writerEpoch,
        expectedRevision: input.expectedRevision,
        body: input.body,
        signal: input.caller.signal,
      });

      let createdSid: string | undefined;
      let createdSession: CatalogSessionRow | undefined;

      // For successful local 'create', immediately register the new session in sourceMap + catalog + Replica!
      if (
        scopeKind === 'project' &&
        (dispatchRes.status === 'accepted' || dispatchRes.status === 'completed') &&
        dispatchRes.result
      ) {
        const rawData =
          dispatchRes.result.data && typeof dispatchRes.result.data === 'object'
            ? (dispatchRes.result.data as Record<string, unknown>)
            : dispatchRes.result;
        const nativeSessionId = typeof rawData.id === 'string' && rawData.id ? rawData.id : undefined;
        if (nativeSessionId) {
          const locDir =
            (rawData.location && typeof rawData.location === 'object' && typeof (rawData.location as { directory?: unknown }).directory === 'string'
              ? (rawData.location as { directory: string }).directory
              : undefined) ||
            (typeof rawData.directory === 'string' ? rawData.directory : undefined) ||
            localDirectory;
          const ensuredBinding =
            localProjectBinding ??
            (() => {
              const reg = store.registerProjectAndLocation({
                projectId: resourceId,
                name: path.basename(locDir) || resourceId,
                instance: { deviceId: selfInstance.deviceId, gatewayId: selfInstance.gatewayId, runtimeId: targetRuntimeId },
                sourceDeviceName: deviceName,
                workspaceRef: locDir || resourceId,
              });
              return { project: reg.project, location: reg.location, isLocal: true };
            })();
          const nativeWorkspaceId =
            (typeof rawData.projectID === 'string' && rawData.projectID ? rawData.projectID : undefined) ||
            locDir ||
            ensuredBinding.location.workspaceRef;
          const { map } = store.resolveOrCreateSourceMap({
            gatewayId: selfInstance.gatewayId,
            runtimeId: targetRuntimeId,
            nativeWorkspaceId,
            nativeSessionId,
            localDirectory: locDir || ensuredBinding.location.workspaceRef,
          });
          const ts = now();
          const title =
            typeof rawData.title === 'string' && rawData.title
              ? rawData.title
              : typeof input.body.title === 'string'
                ? input.body.title
                : '';
          const up = store.upsertSessionLink({
            sid: map.sid,
            projectId: ensuredBinding.project.projectId,
            locationId: ensuredBinding.location.locationId,
            title,
            sourceDeviceName: deviceName,
            writer: {
              deviceId: selfInstance.deviceId,
              gatewayId: selfInstance.gatewayId,
              runtimeId: targetRuntimeId,
              epoch: 1,
            },
            contentRevision: 1,
            activityUpdatedAt: ts,
            createdAt: ts,
            updatedAt: ts,
            archivedAt: 0,
          });
          createdSid = map.sid;
          createdSession = up.session;
          if (up.accepted) {
            await deps.onSessionMutated?.(up.session);
          }
        }
      }

      const receiptResult = createdSid
        ? { ...(dispatchRes.result ?? {}), sid: createdSid }
        : dispatchRes.result;

      const updatedReceipt = store.updateCommandReceipt({
        scopeKind,
        resourceId,
        commandId: input.commandId,
        status: dispatchRes.status,
        result: receiptResult,
        errorCode: dispatchRes.errorCode,
      });

      if (session && input.kind !== 'selection' && !input.body.inboxAction && (dispatchRes.status === 'accepted' || dispatchRes.status === 'completed')) {
        const ts = now();
        const nextRev = Math.max(
          dispatchRes.contentRevision ?? session.contentRevision + 1,
          session.contentRevision + 1,
        );
        const up = store.upsertSessionLink({
          sid: session.sid,
          projectId: session.projectId,
          locationId: session.locationId,
          parentSid: session.parentSid,
          forkSourceSid: session.forkSourceSid,
          title: session.title,
          sourceDeviceName: session.sourceDeviceName,
          writer: session.writer,
          contentRevision: nextRev,
          lastSettledTurn: session.lastSettledTurn,
          activityUpdatedAt: ts,
          createdAt: session.createdAt,
          updatedAt: ts,
          archivedAt: session.archivedAt,
        });
        if (up.accepted) {
          await deps.onSessionMutated?.(up.session);
        }
      }

      const admitStatus: CommandAdmitStatus =
        dispatchRes.status === 'rejected'
          ? 'rejected'
          : dispatchRes.status === 'pending'
            ? 'pending'
            : 'admitted';
      const httpStatus = admitStatus === 'rejected' ? 409 : admitStatus === 'pending' ? 202 : 200;

      return {
        status: httpStatus,
        body: {
          requestId: input.requestId,
          servingInstance: {
            deviceId: selfInstance.deviceId,
            gatewayId: selfInstance.gatewayId,
            runtimeId: targetRuntimeId,
          },
          revision: store.getCatalogRevision(),
          data: {
            status: admitStatus,
            nativeInputId: dispatchRes.nativeInputId ?? nativeInputId,
            receipt: updatedReceipt,
            ...(createdSid ? { sid: createdSid } : {}),
            ...(createdSession ? { session: createdSession } : {}),
          },
        },
      };
    } catch {
      // Mid-flight failure or stream drop: keep receipt as 'pending' for reconciliation, NEVER blindly retry!
      const pendingReceipt = store.getCommandReceipt(scopeKind, resourceId, input.commandId);
      return {
        status: 202,
        body: {
          requestId: input.requestId,
          servingInstance: selfInstance,
          revision: store.getCatalogRevision(),
          data: {
            status: 'pending' satisfies CommandAdmitStatus,
            nativeInputId,
            receipt: pendingReceipt,
            note: 'delivery_uncertain_reconcile_required',
          },
        },
      };
    }
  });
}

export async function handleSessionReceipt(
  deps: SessionOpsDeps,
  input: {
    readonly requestId: string;
    readonly sid?: string;
    readonly commandId?: string;
    readonly projectId?: string;
    readonly locationId?: string;
    readonly createId?: string;
    readonly isRemoteForward?: boolean;
    readonly caller?: Caller;
  },
): Promise<{ readonly status: number; readonly body: CatalogEnvelope<Record<string, unknown>> }> {
  const { store, network, selfInstance } = deps;
  const scopeKind: 'session' | 'project' = input.projectId && input.createId ? 'project' : 'session';
  const resourceId = scopeKind === 'project' ? input.projectId ?? '' : input.sid ?? '';
  const commandId = scopeKind === 'project' ? input.createId ?? '' : input.commandId ?? '';

  if (!resourceId || !commandId) {
    return {
      status: 400,
      body: {
        requestId: input.requestId,
        servingInstance: selfInstance,
        error: { code: 'validation_error', message: 'Provide (sid, commandId) or (projectId, createId)' },
      },
    };
  }

  // Check if the authoritative instance for this receipt is a remote writer
  const receipt = store.getCommandReceipt(scopeKind, resourceId, commandId);
  let remoteTarget: InstanceRef | null = null;
  if (receipt) {
    if (!isLocalInstance(receipt.target, selfInstance)) remoteTarget = receipt.target;
  } else if (scopeKind === 'session') {
    const session = store.getSession(resourceId, true);
    if (session && !isLocalWriter(session, selfInstance)) {
      remoteTarget = session.writer;
    }
  } else {
    const binding = resolveProjectLocationTarget(store, selfInstance, resourceId, input.locationId);
    if (binding && !binding.isLocal) {
      remoteTarget = binding.location.instance;
    }
  }

  if (remoteTarget) {
    // STRICT NO-3RD-HOP!
    if (input.isRemoteForward) {
      return {
        status: 409,
        body: {
          requestId: input.requestId,
          servingInstance: selfInstance,
          error: { code: 'read_only_instance', message: 'Receipt belongs to another instance; third-hop forwarding is forbidden' },
        },
      };
    }

    const offers = await resolveSessionOffers(deps, remoteTarget);
    if (offers.length === 0) {
      return {
        status: 200,
        body: {
          requestId: input.requestId,
          servingInstance: selfInstance,
          data: {
            status: 'unknown',
            note: 'target_instance_unreachable_does_not_imply_unexecuted',
          },
        },
      };
    }

    try {
      const fwdReq = new Request('http://yuri.internal/receipt', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: input.requestId,
          ...(input.sid ? { sid: input.sid } : {}),
          ...(input.commandId ? { commandId: input.commandId } : {}),
          ...(input.projectId ? { projectId: input.projectId } : {}),
          ...(input.locationId ? { locationId: input.locationId } : {}),
          ...(input.createId ? { createId: input.createId } : {}),
        }),
        signal: input.caller?.signal,
      });
      const res = await network.request(offers, fwdReq);
      const parsed = (await res.json().catch(() => ({}))) as CatalogEnvelope<Record<string, unknown>>;
      if (res.ok && parsed.data?.receipt) {
        const reply = parsed.data.receipt as Partial<CommandReceiptRecord>;
        if (reply.commandId !== commandId || reply.resourceId !== resourceId || reply.scopeKind !== scopeKind ||
            !reply.target || !isLocalInstance(reply.target, remoteTarget) || (receipt && reply.writerEpoch !== receipt.writerEpoch)) {
          return { status: 200, body: { requestId: input.requestId, servingInstance: selfInstance, data: { status: 'unknown' } } };
        }
        if (receipt && (reply.status === 'accepted' || reply.status === 'completed' || reply.status === 'rejected')) {
          store.updateCommandReceipt({ scopeKind, resourceId, commandId, status: reply.status,
            ...(scopeKind === 'project' && { result: reply.result }) });
        }
      }
      return { status: res.status, body: parsed };
    } catch (err) {
      const classified = classifyNetworkError(err);
      if (classified.status === 403) {
        return {
          status: 403,
          body: {
            requestId: input.requestId,
            servingInstance: selfInstance,
            error: { code: classified.code, message: classified.message },
          },
        };
      }
      return {
        status: 200,
        body: {
          requestId: input.requestId,
          servingInstance: selfInstance,
          data: {
            status: 'unknown',
            note: 'target_instance_unreachable_does_not_imply_unexecuted',
          },
        },
      };
    }
  }

  if (!receipt) {
    return {
      status: 200,
      body: {
        requestId: input.requestId,
        servingInstance: selfInstance,
        data: {
          status: 'unknown',
          note: 'not_found_does_not_imply_unexecuted',
        },
      },
    };
  }

  return {
    status: 200,
    body: {
      requestId: input.requestId,
      servingInstance: selfInstance,
      data: {
        status: receipt.status === 'pending' ? 'unknown' : receipt.status,
        receipt,
      },
    },
  };
}

export async function handleSessionAttachmentUpload(
  deps: SessionOpsDeps,
  input: {
    readonly requestId: string;
    readonly attachmentId: string;
    readonly sid?: string;
    readonly projectId?: string;
    readonly locationId?: string;
    readonly temporary: boolean;
    readonly request: Request;
    readonly isRemoteForward?: boolean;
    readonly caller: Caller;
  },
): Promise<Response> {
  const { store, network, selfInstance, sessionSource } = deps;
  if (!ATTACHMENT_ID_RE.test(input.attachmentId)) {
    return Response.json(
      {
        requestId: input.requestId,
        servingInstance: selfInstance,
        error: { code: 'validation_error', message: 'Valid attachmentId is required' },
      },
      { status: 400 },
    );
  }
  if (!input.sid && !input.projectId) {
    return Response.json(
      {
        requestId: input.requestId,
        servingInstance: selfInstance,
        error: { code: 'validation_error', message: 'sid or projectId query parameter is required' },
      },
      { status: 400 },
    );
  }

  let remoteTarget: Pick<InstanceRef, 'deviceId' | 'gatewayId'> | null = null;
  let targetReadOnly = false;

  if (input.sid) {
    const session = store.getSession(input.sid, true);
    if (!session) {
      return Response.json(
        {
          requestId: input.requestId,
          servingInstance: selfInstance,
          error: { code: 'not_found', message: `Session '${input.sid}' not found` },
        },
        { status: 404 },
      );
    }
    if (!isLocalWriter(session, selfInstance)) {
      remoteTarget = session.writer;
      targetReadOnly = Boolean(session.readOnly);
    }
  } else if (input.projectId) {
    const binding = resolveProjectLocationTarget(store, selfInstance, input.projectId, input.locationId);
    if (!binding) {
      return Response.json(
        {
          requestId: input.requestId,
          servingInstance: selfInstance,
          error: { code: 'not_found', message: `Project '${input.projectId}' or location not found` },
        },
        { status: 404 },
      );
    }
    if (!binding.isLocal) {
      remoteTarget = binding.location.instance;
    }
  }

  if (remoteTarget) {
    // STRICT NO-3RD-HOP & read-only guard!
    if (input.isRemoteForward || targetReadOnly) {
      return Response.json(
        {
          requestId: input.requestId,
          servingInstance: selfInstance,
          error: { code: 'read_only_instance', message: 'Cannot upload attachments to a read-only or non-writer instance' },
        },
        { status: 409 },
      );
    }

    const offers = await resolveSessionOffers(deps, remoteTarget);
    if (offers.length === 0) {
      return Response.json(
        {
          requestId: input.requestId,
          servingInstance: selfInstance,
          error: { code: 'writer_unreachable', message: 'Target writer instance is currently offline' },
        },
        { status: 503 },
      );
    }

    const params = new URLSearchParams();
    if (input.sid) params.set('sid', input.sid);
    if (input.projectId) params.set('projectId', input.projectId);
    if (input.locationId) params.set('locationId', input.locationId);
    if (input.temporary) params.set('storage', 'temporary');

    const headers = new Headers();
    for (const name of ['content-type', 'x-yuri-mime', 'x-yuri-filename', 'x-yuri-content-length', 'content-length', 'x-yuri-sha256']) {
      const value = input.request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }

    try {
      const fwdInit: RequestInit & { duplex?: 'half' } = {
        method: 'PUT',
        headers,
        signal: input.caller.signal,
        ...(input.request.body ? { body: input.request.body, duplex: 'half' } : {}),
      };
      const fwdReq = new Request(
        `http://yuri.internal/attachment/${encodeURIComponent(input.attachmentId)}?${params.toString()}`,
        fwdInit,
      );
      return await network.request(offers, fwdReq);
    } catch (err) {
      const classified = classifyNetworkError(err);
      return Response.json(
        {
          requestId: input.requestId,
          servingInstance: selfInstance,
          error: { code: classified.code, message: classified.message },
        },
        { status: classified.status },
      );
    }
  }

  // Local writer receives and validates the binary stream atomically
  const expectedSize = Number(
    input.request.headers.get('x-yuri-content-length') ?? input.request.headers.get('content-length') ?? Number.NaN,
  );
  const limit = input.temporary ? MAX_TEMP_ATTACHMENT_BYTES : MAX_PERSISTENT_ATTACHMENT_BYTES;
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) {
    return Response.json(
      {
        requestId: input.requestId,
        servingInstance: selfInstance,
        error: { code: 'validation_error', message: 'Attachment size header is required' },
      },
      { status: 400 },
    );
  }
  if (expectedSize > limit) {
    return Response.json(
      {
        requestId: input.requestId,
        servingInstance: selfInstance,
        error: { code: 'attachment_too_large', message: 'Attachment exceeds maximum allowed size' },
      },
      { status: 413 },
    );
  }
  const expectedSha256 = input.request.headers.get('x-yuri-sha256') ?? '';
  if (!SHA256_HEX_RE.test(expectedSha256)) {
    return Response.json(
      {
        requestId: input.requestId,
        servingInstance: selfInstance,
        error: { code: 'validation_error', message: 'Valid x-yuri-sha256 digest header is required' },
      },
      { status: 400 },
    );
  }
  const mime = (
    input.request.headers.get('x-yuri-mime') ||
    input.request.headers.get('content-type') ||
    'application/octet-stream'
  )
    .split(';', 1)[0]!
    .trim();
  const rawFilename = input.request.headers.get('x-yuri-filename') ?? '';
  let decodedFilename = rawFilename;
  try {
    decodedFilename = decodeURIComponent(rawFilename);
  } catch {
    // keep raw filename when percent-decoding fails
  }

  if (sessionSource?.uploadAttachment) {
    try {
      const saved = await sessionSource.uploadAttachment({
        attachmentId: input.attachmentId,
        temporary: input.temporary,
        expectedSize,
        expectedSha256,
        mime,
        filename: decodedFilename,
        body: input.request.body,
        signal: input.caller.signal,
      });
      return Response.json({
        requestId: input.requestId,
        servingInstance: selfInstance,
        data: { success: true, attachmentId: input.attachmentId, ...saved },
      });
    } catch (err) {
      return Response.json(
        {
          requestId: input.requestId,
          servingInstance: selfInstance,
          error: { code: 'attachment_upload_failed', message: err instanceof Error ? err.message : 'Upload failed' },
        },
        { status: 400 },
      );
    }
  }

  const rawExt = path.extname(decodedFilename.trim()).toLowerCase();
  const safeExt = /^\.[a-z0-9]{1,10}$/.test(rawExt) ? rawExt : '';
  const ext = ATTACHMENT_EXTENSIONS[mime] ?? (safeExt || '.bin');
  const root = input.temporary
    ? path.join(os.tmpdir(), 'yuri-prompt-attachments')
    : path.join(deps.dataDir, 'prompt-attachments');
  await fsp.mkdir(root, { recursive: true, mode: 0o700 });
  const target = path.join(root, `${expectedSha256}${ext}`);
  const tempTarget = path.join(root, `.${expectedSha256}.${crypto.randomUUID()}.tmp`);

  const hash = crypto.createHash('sha256');
  let size = 0;
  let fileHandle: fsp.FileHandle | null = null;
  let committed = false;

  try {
    fileHandle = await fsp.open(tempTarget, 'wx', 0o600);
    if (input.request.body) {
      const reader = input.request.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          size += value.byteLength;
          if (size > expectedSize) {
            return Response.json(
              {
                requestId: input.requestId,
                servingInstance: selfInstance,
                error: { code: 'attachment_size_mismatch', message: 'Attachment size exceeds declared length' },
              },
              { status: 400 },
            );
          }
          hash.update(value);
          let offset = 0;
          while (offset < value.byteLength) {
            const { bytesWritten } = await fileHandle.write(value, offset, value.byteLength - offset);
            if (bytesWritten <= 0) throw new Error('attachment_write_failed');
            offset += bytesWritten;
          }
        }
      } finally {
        reader.releaseLock();
      }
    }
    if (size !== expectedSize) {
      return Response.json(
        {
          requestId: input.requestId,
          servingInstance: selfInstance,
          error: { code: 'attachment_size_mismatch', message: 'Attachment size mismatch' },
        },
        { status: 400 },
      );
    }
    const actualSha256 = hash.digest('hex');
    if (actualSha256 !== expectedSha256) {
      return Response.json(
        {
          requestId: input.requestId,
          servingInstance: selfInstance,
          error: { code: 'attachment_hash_mismatch', message: 'Attachment digest mismatch' },
        },
        { status: 400 },
      );
    }
    await fileHandle.close();
    fileHandle = null;
    await fsp.rename(tempTarget, target);
    committed = true;
    return Response.json({
      requestId: input.requestId,
      servingInstance: selfInstance,
      data: {
        success: true,
        attachmentId: input.attachmentId,
        path: target,
        size,
        mime,
        sha256: actualSha256,
      },
    });
  } finally {
    if (fileHandle) await fileHandle.close().catch(() => {});
    if (!committed) await fsp.rm(tempTarget, { force: true }).catch(() => {});
  }
}

export async function reconcileAllPendingReceipts(deps: SessionOpsDeps): Promise<{
  readonly reconciled: number;
  readonly unknown: number;
  readonly accepted: number;
  readonly completed: number;
  readonly rejected: number;
}> {
  const { store, sessionSource } = deps;
  const pending = store.listPendingReceipts();
  let reconciled = 0;
  let unknown = 0;
  let accepted = 0;
  let completed = 0;
  let rejected = 0;

  for (const receipt of pending) {
    if (!isLocalInstance(receipt.target, deps.selfInstance)) continue;
    const sourceMap = receipt.scopeKind === 'session' ? store.getSourceMapBySid(receipt.resourceId) : null;
    if (!sessionSource?.reconcileNativeInput) {
      store.updateCommandReceipt({
        scopeKind: receipt.scopeKind,
        resourceId: receipt.resourceId,
        commandId: receipt.commandId,
        status: 'unknown',
        errorCode: 'reconciler_unavailable',
      });
      unknown += 1;
      reconciled += 1;
      continue;
    }

    let outcome: 'accepted' | 'completed' | 'rejected' | 'not_found' | 'unknown';
    try {
      outcome = await sessionSource.reconcileNativeInput({
        nativeSessionId: sourceMap?.nativeSessionId ?? receipt.resourceId,
        nativeInputId: receipt.nativeInputId,
        runtimeId: sourceMap?.runtimeId ?? receipt.target.runtimeId,
      });
    } catch {
      outcome = 'unknown';
    }

    if (outcome === 'completed') {
      store.updateCommandReceipt({
        scopeKind: receipt.scopeKind,
        resourceId: receipt.resourceId,
        commandId: receipt.commandId,
        status: 'completed',
      });
      completed += 1;
    } else if (outcome === 'accepted') {
      store.updateCommandReceipt({
        scopeKind: receipt.scopeKind,
        resourceId: receipt.resourceId,
        commandId: receipt.commandId,
        status: 'accepted',
      });
      accepted += 1;
    } else if (outcome === 'rejected') {
      store.updateCommandReceipt({
        scopeKind: receipt.scopeKind,
        resourceId: receipt.resourceId,
        commandId: receipt.commandId,
        status: 'rejected',
      });
      rejected += 1;
    } else {
      // 'not_found' or 'unknown' -> mark unknown for manual verification, NEVER blindly retry!
      store.updateCommandReceipt({
        scopeKind: receipt.scopeKind,
        resourceId: receipt.resourceId,
        commandId: receipt.commandId,
        status: 'unknown',
        errorCode: outcome === 'not_found' ? 'native_input_not_found' : 'native_input_uncertain',
      });
      unknown += 1;
    }
    reconciled += 1;
  }

  return { reconciled, unknown, accepted, completed, rejected };
}

export async function handleSessionTakeover(
  deps: SessionOpsDeps,
  input: {
    readonly requestId: string;
    readonly action: 'freeze' | 'export' | 'retire' | 'activate' | 'fork';
    readonly sid: string;
    readonly payload: Record<string, unknown>;
  },
): Promise<{ readonly status: number; readonly body: CatalogEnvelope<Record<string, unknown>> }> {
  const { store, selfInstance, deviceName, now, sessionSource } = deps;
  const session = store.getSession(input.sid, true);
  if (!session) {
    return {
      status: 404,
      body: {
        requestId: input.requestId,
        servingInstance: selfInstance,
        error: { code: 'not_found', message: `Session '${input.sid}' not found` },
      },
    };
  }

  if (input.action === 'freeze') {
    if (!isLocalWriter(session, selfInstance)) {
      return {
        status: 409,
        body: {
          requestId: input.requestId,
          servingInstance: selfInstance,
          error: { code: 'not_current_writer', message: 'Only current writer can freeze session' },
        },
      };
    }
    return withSessionSerialLock(`${deps.spaceId}:session:${session.sid}`, async () => {
      const saved = store.saveHandover({
        sid: session.sid,
        writerEpoch: session.writer.epoch,
        state: 'frozen',
      });
      return {
        status: 200,
        body: {
          requestId: input.requestId,
          servingInstance: selfInstance,
          data: { sid: session.sid, writerEpoch: session.writer.epoch, state: saved.state },
        },
      };
    });
  }

  if (input.action === 'export') {
    if (!isLocalWriter(session, selfInstance)) {
      return {
        status: 409,
        body: {
          requestId: input.requestId,
          servingInstance: selfInstance,
          error: { code: 'not_current_writer', message: 'Only current writer can export handover state' },
        },
      };
    }
    const sourceMap = store.getSourceMapBySid(session.sid);
    const pendingSideEffects =
      sourceMap && sessionSource?.getPendingSideEffects
        ? await sessionSource.getPendingSideEffects(sourceMap.nativeSessionId, sourceMap.runtimeId)
        : 0;
    const exported =
      sourceMap && sessionSource?.exportEngineState
        ? await sessionSource.exportEngineState(sourceMap.nativeSessionId, sourceMap.runtimeId)
        : { exportable: true };
    return {
      status: 200,
      body: {
        requestId: input.requestId,
        servingInstance: selfInstance,
        data: {
          sid: session.sid,
          writerEpoch: session.writer.epoch,
          pendingSideEffects,
          ...exported,
        },
      },
    };
  }

  if (input.action === 'retire') {
    if (!isLocalWriter(session, selfInstance)) {
      return {
        status: 409,
        body: {
          requestId: input.requestId,
          servingInstance: selfInstance,
          error: { code: 'not_current_writer', message: 'Only current writer can retire epoch' },
        },
      };
    }
    return withSessionSerialLock(`${deps.spaceId}:session:${session.sid}`, async () => {
      const existing = store.getHandover(session.sid, session.writer.epoch);
      if (existing?.state === 'retired') {
        // Idempotent re-fetch of unique handoverToken after lost ack!
        return {
          status: 200,
          body: {
            requestId: input.requestId,
            servingInstance: selfInstance,
            data: {
              sid: session.sid,
              retired: true,
              previousWriterEpoch: session.writer.epoch,
              nextWriterEpoch: session.writer.epoch + 1,
              handoverToken: existing.handoverToken,
              target: existing.target,
              stateDigest: existing.stateDigest,
              worktreeRef: existing.worktreeRef,
            },
          },
        };
      }

      const sourceMap = store.getSourceMapBySid(session.sid);
      const pendingSideEffects =
        sourceMap && sessionSource?.getPendingSideEffects
          ? await sessionSource.getPendingSideEffects(sourceMap.nativeSessionId, sourceMap.runtimeId)
          : 0;
      if (pendingSideEffects > 0) {
        return {
          status: 409,
          body: {
            requestId: input.requestId,
            servingInstance: selfInstance,
            error: {
              code: 'pending_side_effects',
              message: `Cannot retire writer while ${pendingSideEffects} tool side-effects are pending`,
            },
          },
        };
      }

      const exported =
        sourceMap && sessionSource?.exportEngineState
          ? await sessionSource.exportEngineState(sourceMap.nativeSessionId, sourceMap.runtimeId)
          : { exportable: true };
      if (!exported.exportable) {
        return {
          status: 409,
          body: {
            requestId: input.requestId,
            servingInstance: selfInstance,
            error: {
              code: 'engine_not_exportable',
              message: exported.reason ?? 'Engine does not support handover export; fork instead',
            },
          },
        };
      }

      const targetRaw = input.payload.target as Partial<InstanceRef> | undefined;
      if (!targetRaw?.deviceId || !targetRaw?.gatewayId || !targetRaw?.runtimeId) {
        return {
          status: 400,
          body: {
            requestId: input.requestId,
            servingInstance: selfInstance,
            error: { code: 'validation_error', message: 'target { deviceId, gatewayId, runtimeId } required' },
          },
        };
      }
      const target: InstanceRef = {
        deviceId: targetRaw.deviceId,
        gatewayId: targetRaw.gatewayId,
        runtimeId: targetRaw.runtimeId,
      };
      const handoverToken = `hto_${crypto.randomBytes(24).toString('hex')}`;
      const retired = store.saveHandover({
        sid: session.sid,
        writerEpoch: session.writer.epoch,
        state: 'retired',
        handoverToken,
        target,
        stateDigest: exported.stateDigest,
        worktreeRef: exported.worktreeRef,
      });

      return {
        status: 200,
        body: {
          requestId: input.requestId,
          servingInstance: selfInstance,
          data: {
            sid: session.sid,
            retired: true,
            previousWriterEpoch: session.writer.epoch,
            nextWriterEpoch: session.writer.epoch + 1,
            handoverToken: retired.handoverToken,
            target,
            stateDigest: retired.stateDigest,
            worktreeRef: retired.worktreeRef,
          },
        },
      };
    });
  }

  if (input.action === 'activate') {
    const handoverToken = typeof input.payload.handoverToken === 'string' ? input.payload.handoverToken.trim() : '';
    const newWriterEpoch = typeof input.payload.newWriterEpoch === 'number' ? input.payload.newWriterEpoch : session.writer.epoch + 1;
    if (!handoverToken) {
      return {
        status: 400,
        body: {
          requestId: input.requestId,
          servingInstance: selfInstance,
          error: { code: 'missing_handover_token', message: 'Irreversible handoverToken from source retirement is required' },
        },
      };
    }
    if (newWriterEpoch <= session.writer.epoch) {
      return {
        status: 409,
        body: {
          requestId: input.requestId,
          servingInstance: selfInstance,
          error: { code: 'stale_writer_epoch', message: 'newWriterEpoch must strictly exceed current writerEpoch' },
        },
      };
    }

    const runtimeId =
      typeof input.payload.runtimeId === 'string' && input.payload.runtimeId
        ? input.payload.runtimeId
        : selfInstance.runtimeId;
    const nativeWorkspaceId = String(input.payload.nativeWorkspaceId ?? session.projectId);
    const nativeSessionId = String(input.payload.nativeSessionId ?? session.sid);
    const localDirectory = String(input.payload.localDirectory ?? '');

    store.resolveOrCreateSourceMap({
      gatewayId: selfInstance.gatewayId,
      runtimeId,
      nativeWorkspaceId,
      nativeSessionId,
      localDirectory,
      preferredSid: session.sid,
    });

    const ts = now();
    const updated = store.upsertSessionLink({
      sid: session.sid,
      projectId: session.projectId,
      locationId: session.locationId,
      parentSid: session.parentSid,
      forkSourceSid: session.forkSourceSid,
      title: session.title,
      sourceDeviceName: deviceName,
      writer: {
        deviceId: selfInstance.deviceId,
        gatewayId: selfInstance.gatewayId,
        runtimeId,
        epoch: newWriterEpoch,
      },
      contentRevision: session.contentRevision + 1,
      lastSettledTurn: session.lastSettledTurn,
      activityUpdatedAt: Math.max(session.activityUpdatedAt, ts),
      createdAt: session.createdAt,
      updatedAt: ts,
      archivedAt: session.archivedAt,
      readOnly: false,
    });

    if (!updated.accepted) {
      return {
        status: 409,
        body: {
          requestId: input.requestId,
          servingInstance: selfInstance,
          error: { code: updated.reason ?? 'activation_rejected', message: 'Could not activate new writer epoch' },
        },
      };
    }

    store.saveHandover({
      sid: session.sid,
      writerEpoch: newWriterEpoch,
      state: 'activated',
      handoverToken,
      target: { deviceId: selfInstance.deviceId, gatewayId: selfInstance.gatewayId, runtimeId },
    });
    await deps.onSessionMutated?.(updated.session);

    return {
      status: 200,
      body: {
        requestId: input.requestId,
        servingInstance: selfInstance,
        revision: store.getCatalogRevision(),
        data: {
          sid: session.sid,
          writerEpoch: newWriterEpoch,
          session: updated.session,
        },
      },
    };
  }

  if (input.action === 'fork') {
    const workspaceRef = String(input.payload.workspaceRef ?? '').trim() || `fork://${session.projectId}`;
    const nativeSessionId =
      typeof input.payload.nativeSessionId === 'string' && input.payload.nativeSessionId
        ? input.payload.nativeSessionId
        : `fork_${crypto.randomBytes(12).toString('hex')}`;
    const runtimeId =
      typeof input.payload.runtimeId === 'string' && input.payload.runtimeId
        ? input.payload.runtimeId
        : selfInstance.runtimeId;
    const { project, location } = store.registerProjectAndLocation({
      projectId: session.projectId,
      name: store.getProject(session.projectId)?.name ?? 'Forked Project',
      instance: { deviceId: selfInstance.deviceId, gatewayId: selfInstance.gatewayId, runtimeId },
      sourceDeviceName: deviceName,
      workspaceRef,
    });
    const { map } = store.resolveOrCreateSourceMap({
      gatewayId: selfInstance.gatewayId,
      runtimeId,
      nativeWorkspaceId: workspaceRef,
      nativeSessionId,
      localDirectory: workspaceRef,
    });
    const ts = now();
    const forked = store.upsertSessionLink({
      sid: map.sid,
      projectId: project.projectId,
      locationId: location.locationId,
      forkSourceSid: session.sid,
      title: typeof input.payload.title === 'string' && input.payload.title ? input.payload.title : `${session.title} (fork)`,
      sourceDeviceName: deviceName,
      writer: {
        deviceId: selfInstance.deviceId,
        gatewayId: selfInstance.gatewayId,
        runtimeId,
        epoch: 1,
      },
      contentRevision: 1,
      activityUpdatedAt: ts,
      createdAt: ts,
      updatedAt: ts,
      archivedAt: 0,
    });
    await deps.onSessionMutated?.(forked.session);
    return {
      status: 200,
      body: {
        requestId: input.requestId,
        servingInstance: selfInstance,
        revision: store.getCatalogRevision(),
        data: { session: forked.session },
      },
    };
  }

  return {
    status: 400,
    body: {
      requestId: input.requestId,
      servingInstance: selfInstance,
      error: { code: 'unknown_action', message: `Unsupported takeover action: ${String(input.action)}` },
    },
  };
}
