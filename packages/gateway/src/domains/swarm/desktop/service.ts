import crypto from 'node:crypto';
import os from 'node:os';
import {
  parseRemoteDesktopClientMessage,
  type RemoteDesktopService,
  type RemoteDesktopSessionHandle,
  type RemoteDesktopTransport,
} from '../../ops/remote-desktop.ts';
import type { Caller, Feature, Handler, Identity, Network, Offer } from '../contracts.ts';
import { isSwarmNetworkError } from '../network/errors.ts';
import { bindResponse } from '../stream.ts';
import {
  createDesktopFrameDecoder,
  decodeJsonFramePayload,
  DEFAULT_REATTACH_GRACE_MS,
  DESKTOP_FRAMING,
  DESKTOP_HOST_BASE_URL,
  DESKTOP_SERVICE,
  DESKTOP_STREAM_CONTENT_TYPE,
  encodeDesktopFrame,
  hasForbiddenIdentityKeys,
  isPlainObject,
  isSamePrincipal,
  isSameTenant,
  isValidId,
  MAX_PREATTACH_SIGNALS,
  noStoreJson,
  ownerKeyForPrincipal,
  parseDesktopRoute,
  parseInputBatch,
  parseInputEnvelope,
  parseLocalTargetProxyRoute,
  readBoundedJsonBody,
  swarmDesktopHostId,
  type SwarmDesktopCapability,
  type SwarmDesktopInputEnvelope,
  type SwarmDesktopOfferView,
  type SwarmDesktopSessionCreated,
} from './protocol.ts';

export interface SwarmDesktopOptions {
  /** Human-readable device name published in 'desktop' offer metadata (defaults to os.hostname()). */
  readonly selfName?: string;
  /**
   * Optional host clipboard authorization predicate (fail-closed by default when omitted
   * unless explicitly granted per device via `setClipboardPermission` / local owner route).
   */
  readonly authorizeClipboard?: (principal: Identity) => boolean | Promise<boolean>;
  /**
   * Grace window (ms) to keep the virtual display & native session alive while a client
   * reattaches its stream after a transient path switch (Direct <-> Relay, Wi-Fi <-> Cellular).
   * Explicit close and permission revocation ALWAYS tear down immediately with zero grace.
   */
  readonly reattachGraceMs?: number;
  /** Clock injection for deterministic testing. */
  readonly now?: () => number;
}

export interface SwarmDesktopActiveInfo {
  readonly sessionId: string;
  readonly deviceId: string;
  readonly instanceId: string;
  readonly clipboardAllowed: boolean;
  readonly connectedAt: number;
  readonly streamAttached: boolean;
  readonly lastInputSeq: number;
}

export interface SwarmDesktopFeature extends Feature {
  setClipboardPermission(deviceId: string, allowed: boolean): void;
  getClipboardPermission(deviceId: string): boolean;
  isClipboardAllowed(principal: Identity): Promise<boolean>;
  getActiveSession(): SwarmDesktopActiveInfo | null;
  disconnectDevice(deviceId: string): void;
  listRemoteDesktops(): readonly Offer[];
  close(): Promise<void>;
}

interface AttachedDownlink {
  readonly id: number;
  readonly transport: RemoteDesktopTransport;
  readonly close: (code?: string) => void;
}

interface ActiveSwarmDesktopSession {
  readonly sessionId: string;
  readonly principal: Identity;
  readonly ownerKey: string;
  readonly requestedClipboard: boolean;
  readonly createdAt: number;
  readonly authoritySignal: AbortSignal;
  onAuthorityAbort: () => void;
  clipboardGranted: boolean;
  lastInputSeq: number;
  handle: RemoteDesktopSessionHandle | null;
  preAttachQueue: string[];
  downlink: AttachedDownlink | null;
  graceTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
}

function createStreamingSink(
  onDetach: () => void,
  onCancel?: () => void,
): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly transport: RemoteDesktopTransport;
  readonly closeSink: () => void;
  readonly isClosed: () => boolean;
} {
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  let queuedBytes = 0;
  const pending: Uint8Array[] = [];

  const flush = () => {
    if (!controller || closed) return;
    while (pending.length > 0 && (controller.desiredSize === null || controller.desiredSize > 0)) {
      const chunk = pending.shift()!;
      queuedBytes = Math.max(0, queuedBytes - chunk.byteLength);
      try {
        controller.enqueue(chunk);
      } catch {
        closed = true;
        pending.length = 0;
        queuedBytes = 0;
        onDetach();
        return;
      }
    }
  };

  const closeSink = () => {
    if (closed) return;
    closed = true;
    pending.length = 0;
    queuedBytes = 0;
    try {
      controller?.close();
    } catch {
      // Ignore already closed stream
    }
    controller = null;
  };

  const stream = new ReadableStream<Uint8Array>(
    {
      start(ctrl) {
        controller = ctrl;
        flush();
      },
      pull() {
        flush();
      },
      cancel() {
        if (closed) return;
        closed = true;
        pending.length = 0;
        queuedBytes = 0;
        controller = null;
        onCancel?.();
        onDetach();
      },
    },
    { highWaterMark: 4 },
  );

  const transport: RemoteDesktopTransport = {
    send(data) {
      if (closed) return false;
      let frame: Uint8Array;
      try {
        frame = typeof data === 'string' ? encodeDesktopFrame('json', data) : encodeDesktopFrame('binary', data);
      } catch {
        return false;
      }
      if (controller && pending.length === 0 && (controller.desiredSize === null || controller.desiredSize > 0)) {
        try {
          controller.enqueue(frame);
          return true;
        } catch {
          closed = true;
          onDetach();
          return false;
        }
      }
      pending.push(frame);
      queuedBytes += frame.byteLength;
      return true;
    },
    close(_code, reason) {
      if (reason && !closed) {
        try {
          const errFrame = encodeDesktopFrame('json', JSON.stringify({ type: 'error', code: reason }));
          if (controller && pending.length === 0) {
            controller.enqueue(errFrame);
          } else {
            pending.push(errFrame);
          }
        } catch {
          // Best-effort error delivery before closing stream
        }
      }
      closeSink();
    },
    getBufferedAmount() {
      return queuedBytes;
    },
  };

  return {
    stream,
    transport,
    closeSink,
    isClosed: () => closed,
  };
}

export function createDesktop(
  network: Network,
  remoteDesktop: RemoteDesktopService,
  options: SwarmDesktopOptions = {},
): SwarmDesktopFeature {
  const now = options.now ?? Date.now;
  const reattachGraceMs = Math.max(0, options.reattachGraceMs ?? DEFAULT_REATTACH_GRACE_MS);
  const shutdown = new AbortController();
  const clipboardGrants = new Map<string, boolean>();
  let closed = false;
  let activeSession: ActiveSwarmDesktopSession | null = null;
  let nextDownlinkId = 1;

  const evaluateHostClipboardPolicy = async (principal: Identity): Promise<boolean> => {
    if (options.authorizeClipboard) {
      try {
        return Boolean(await options.authorizeClipboard(principal));
      } catch {
        return false;
      }
    }
    return clipboardGrants.get(principal.deviceId) === true;
  };

  const evaluateHostClipboardSync = (principal: Identity): boolean => {
    if (options.authorizeClipboard) {
      try {
        const res = options.authorizeClipboard(principal);
        if (typeof res === 'boolean') return res;
        // Async predicates update `activeSession.clipboardGranted` on async boundary; fail-closed otherwise
        return activeSession?.principal.deviceId === principal.deviceId ? activeSession.clipboardGranted : false;
      } catch {
        return false;
      }
    }
    return clipboardGrants.get(principal.deviceId) === true;
  };

  const clearGraceTimer = (session: ActiveSwarmDesktopSession) => {
    if (session.graceTimer) {
      clearTimeout(session.graceTimer);
      session.graceTimer = null;
    }
  };

  const teardownSession = (session: ActiveSwarmDesktopSession, reason?: string, wsCode = 1000) => {
    if (session.closed) return;
    session.closed = true;
    clearGraceTimer(session);
    session.authoritySignal.removeEventListener('abort', session.onAuthorityAbort);
    if (activeSession === session) {
      activeSession = null;
    }
    session.preAttachQueue = [];
    const dl = session.downlink;
    session.downlink = null;
    const handle = session.handle;
    session.handle = null;
    if (handle && !handle.closed) {
      handle.close(reason, wsCode);
    }
    dl?.close(reason);
  };

  const armGraceTimer = (session: ActiveSwarmDesktopSession) => {
    clearGraceTimer(session);
    if (session.closed) return;
    if (reattachGraceMs === 0) {
      teardownSession(session, 'connection_failed', 1001);
      return;
    }
    session.graceTimer = setTimeout(() => {
      session.graceTimer = null;
      if (!session.closed && !session.downlink) {
        teardownSession(session, 'connection_failed', 1001);
      }
    }, reattachGraceMs);
    session.graceTimer.unref?.();
  };

  const detachDownlink = (session: ActiveSwarmDesktopSession, downlinkId: number, immediateTeardown: boolean) => {
    if (session.closed) return;
    if (session.downlink?.id !== downlinkId) return;
    session.downlink = null;

    if (immediateTeardown || session.authoritySignal.aborted || shutdown.signal.aborted) {
      teardownSession(session, 'authentication_required', 4001);
      return;
    }

    // Transient drop (e.g. path switch): immediately release held keys to prevent sticky input
    // while keeping the virtual display alive for the bounded reattach grace window.
    session.handle?.detachTransport();
    armGraceTimer(session);
  };

  const applyInputEnvelope = async (
    session: ActiveSwarmDesktopSession,
    envelope: SwarmDesktopInputEnvelope,
  ): Promise<{ readonly status: 'applied' | 'duplicate' | 'dropped' | 'clipboard_denied' | 'invalid' | 'closed'; readonly pong?: { readonly type: 'pong'; readonly ts?: number } }> => {
    if (session.closed || !session.handle || session.handle.closed) {
      return { status: 'closed' };
    }

    // Refresh clipboard authorization before handling clipboard/copy inputs
    const hostPermits = await evaluateHostClipboardPolicy(session.principal);
    session.clipboardGranted = session.requestedClipboard && hostPermits;

    if (envelope.seq !== undefined) {
      if (envelope.seq <= session.lastInputSeq) {
        return { status: 'duplicate' };
      }
      session.lastInputSeq = envelope.seq;
    }

    const result = session.handle.handleMessage(envelope.message);
    if (!result.ok) {
      if (result.code === 'clipboard_denied') return { status: 'clipboard_denied' };
      if (result.code === 'closed') return { status: 'closed' };
      return { status: 'invalid' };
    }
    if (result.dropped) {
      return { status: 'dropped' };
    }
    return { status: 'applied', ...(result.pong ? { pong: result.pong } : {}) };
  };

  const attachStreamToSession = (
    session: ActiveSwarmDesktopSession,
    resume: boolean,
    callerSignal: AbortSignal,
  ): { readonly stream: ReadableStream<Uint8Array>; readonly downlinkId: number; readonly transport: RemoteDesktopTransport } => {
    clearGraceTimer(session);

    // Replace any stale prior downlink cleanly without tearing down the underlying virtual display
    if (session.downlink) {
      const prev = session.downlink;
      session.downlink = null;
      prev.close();
    }
    if (resume) {
      session.handle?.releaseHeldInputs();
    }

    const downlinkId = nextDownlinkId++;

    const onStreamSignalAbort = () => {
      const revoked = session.authoritySignal.aborted || shutdown.signal.aborted;
      detachDownlink(session, downlinkId, revoked);
    };

    const streamSink = createStreamingSink(
      () => {
        callerSignal.removeEventListener('abort', onStreamSignalAbort);
        const revoked = session.authoritySignal.aborted || shutdown.signal.aborted;
        detachDownlink(session, downlinkId, revoked);
      },
    );

    callerSignal.addEventListener('abort', onStreamSignalAbort, { once: true });

    session.downlink = {
      id: downlinkId,
      transport: streamSink.transport,
      close(reason) {
        callerSignal.removeEventListener('abort', onStreamSignalAbort);
        streamSink.transport.close(reason ? 1011 : 1000, reason);
      },
    };

    // Flush any signals buffered between POST /sessions and first stream attach (e.g. initial `ready`)
    const buffered = session.preAttachQueue;
    session.preAttachQueue = [];
    for (const rawSignal of buffered) {
      streamSink.transport.send(rawSignal);
    }

    // Rebind the live RemoteDesktopSession onto this downlink; request fresh IDR keyframe on resume
    session.handle?.rebindTransport(streamSink.transport, { requestKeyframe: resume });

    return {
      stream: streamSink.stream,
      downlinkId,
      transport: streamSink.transport,
    };
  };

  const remoteHandler: Handler = async (request: Request, caller: Caller): Promise<Response> => {
    if (closed || shutdown.signal.aborted) {
      return noStoreJson({ code: 'desktop_closed' }, 503);
    }

    if (!isSameTenant(caller.principal, network.self)) {
      return noStoreJson({ code: 'forbidden' }, 403);
    }

    const parsed = parseDesktopRoute(request);
    if (!parsed) {
      return noStoreJson({ code: 'not_found' }, 404);
    }

    if (parsed.kind === 'capability') {
      const cap = remoteDesktop.getCapability();
      const clipboardAllowed = await evaluateHostClipboardPolicy(caller.principal);
      const body: SwarmDesktopCapability = {
        ...cap,
        clipboardAllowed,
        occupied: remoteDesktop.hasActiveSession(),
        framing: DESKTOP_FRAMING,
      };
      return noStoreJson(body, 200);
    }

    if (parsed.kind === 'create_session') {
      if (isSamePrincipal(caller.principal, network.self)) {
        return noStoreJson({ code: 'self_control_denied' }, 403);
      }

      const bodyResult = await readBoundedJsonBody(request);
      if (!bodyResult.ok) {
        return noStoreJson({ code: bodyResult.code }, bodyResult.status);
      }
      const body = bodyResult.value;
      if (hasForbiddenIdentityKeys(body)) {
        return noStoreJson({ code: 'invalid_request' }, 400);
      }

      const requestedClipboard = body.clipboard === true;
      if (body.clipboard !== undefined && typeof body.clipboard !== 'boolean') {
        return noStoreJson({ code: 'invalid_request' }, 400);
      }

      let initialHello: ReturnType<typeof parseRemoteDesktopClientMessage> = null;
      if (body.hello !== undefined) {
        if (!isPlainObject(body.hello) || hasForbiddenIdentityKeys(body.hello)) {
          return noStoreJson({ code: 'invalid_message' }, 400);
        }
        initialHello = parseRemoteDesktopClientMessage(JSON.stringify(body.hello));
        if (!initialHello || initialHello.type !== 'hello') {
          return noStoreJson({ code: 'invalid_message' }, 400);
        }
      }

      const cap = remoteDesktop.getCapability();
      if (!cap.supported) {
        return noStoreJson({ code: 'unsupported' }, 501);
      }
      if (!cap.enabled) {
        return noStoreJson({ code: 'disabled' }, 403);
      }
      if (remoteDesktop.hasActiveSession() || (activeSession && !activeSession.closed)) {
        return noStoreJson({ code: 'occupied' }, 409);
      }

      const hostPermitsClipboard = await evaluateHostClipboardPolicy(caller.principal);
      const clipboardAllowed = requestedClipboard && hostPermitsClipboard;
      const sessionId = crypto.randomBytes(16).toString('hex');

      const authoritySignal = AbortSignal.any([shutdown.signal, caller.signal]);
      const session: ActiveSwarmDesktopSession = {
        sessionId,
        principal: caller.principal,
        ownerKey: ownerKeyForPrincipal(caller.principal),
        requestedClipboard,
        createdAt: now(),
        authoritySignal,
        onAuthorityAbort: () => {},
        clipboardGranted: clipboardAllowed,
        lastInputSeq: 0,
        handle: null,
        preAttachQueue: [],
        downlink: null,
        graceTimer: null,
        closed: false,
      };
      const onAuthorityAbort = () => {
        teardownSession(session, 'authentication_required', 4001);
      };
      session.onAuthorityAbort = onAuthorityAbort;

      const preAttachTransport: RemoteDesktopTransport = {
        send(data) {
          if (session.closed) return false;
          if (session.downlink) {
            return session.downlink.transport.send(data);
          }
          if (typeof data === 'string') {
            if (session.preAttachQueue.length < MAX_PREATTACH_SIGNALS) {
              session.preAttachQueue.push(data);
              return true;
            }
            return false;
          }
          // Drop binary video frames until a stream attaches; attach/rebind requests a keyframe.
          return false;
        },
        close(_code, reason) {
          teardownSession(session, reason);
        },
        getBufferedAmount() {
          return session.downlink?.transport.getBufferedAmount?.() ?? 0;
        },
      };

      const opened = remoteDesktop.openSession(preAttachTransport, {
        ownerKey: session.ownerKey,
        signal: authoritySignal,
        allowClipboard: () => session.requestedClipboard && evaluateHostClipboardSync(session.principal) && session.clipboardGranted,
        onClosed(code) {
          teardownSession(session, code);
        },
      });

      if (!opened.ok) {
        const status = opened.code === 'unsupported' ? 501 : opened.code === 'disabled' ? 403 : 409;
        return noStoreJson({ code: opened.code }, status);
      }

      session.handle = opened.session;
      activeSession = session;
      if (authoritySignal.aborted) {
        teardownSession(session, 'authentication_required', 4001);
        return noStoreJson({ code: 'access_revoked' }, 403);
      }
      authoritySignal.addEventListener('abort', onAuthorityAbort, { once: true });

      if (initialHello) {
        opened.session.handleMessage(initialHello);
      }

      // Start grace window so an abandoned POST /sessions cannot hold occupancy forever
      armGraceTimer(session);

      const responseBody: SwarmDesktopSessionCreated = {
        sessionId,
        protocolVersion: cap.protocolVersion ?? 2,
        framing: DESKTOP_FRAMING,
        clipboardAllowed,
        reattachGraceMs,
        capability: cap,
      };
      return noStoreJson(responseBody, 201);
    }

    // All remaining routes require matching an active session owned by caller.principal
    const session = activeSession;
    if (!session || session.closed || session.sessionId !== parsed.sessionId) {
      return noStoreJson({ code: 'session_not_found' }, 404);
    }
    if (!isSamePrincipal(session.principal, caller.principal)) {
      return noStoreJson({ code: 'forbidden' }, 403);
    }

    if (parsed.kind === 'delete_session') {
      teardownSession(session);
      return noStoreJson({ closed: true }, 200);
    }

    // Re-verify live host capability on every stream/channel/input call (fail-closed if user disables remote desktop)
    const liveCap = remoteDesktop.getCapability();
    if (!liveCap.supported || !liveCap.enabled) {
      const code = !liveCap.supported ? 'unsupported' : 'disabled';
      teardownSession(session, code, 1008);
      return noStoreJson({ code }, !liveCap.supported ? 501 : 403);
    }

    if (parsed.kind === 'session_input') {
      const bodyResult = await readBoundedJsonBody(request);
      if (!bodyResult.ok) {
        return noStoreJson({ code: bodyResult.code }, bodyResult.status);
      }
      const batch = parseInputBatch(bodyResult.value);
      if (!batch) {
        return noStoreJson({ code: 'invalid_message' }, 400);
      }

      let applied = 0;
      let duplicates = 0;
      let dropped = 0;
      let pong: { readonly type: 'pong'; readonly ts?: number } | undefined;

      for (const envelope of batch) {
        const outcome = await applyInputEnvelope(session, envelope);
        if (outcome.status === 'clipboard_denied') {
          return noStoreJson({ code: 'clipboard_denied', applied, duplicates, lastSeq: session.lastInputSeq }, 403);
        }
        if (outcome.status === 'closed') {
          return noStoreJson({ code: 'session_closed' }, 410);
        }
        if (outcome.status === 'invalid') {
          return noStoreJson({ code: 'invalid_message' }, 400);
        }
        if (outcome.status === 'duplicate') {
          duplicates += 1;
        } else if (outcome.status === 'dropped') {
          dropped += 1;
        } else {
          applied += 1;
          if (outcome.pong) pong = outcome.pong;
        }
      }

      return noStoreJson(
        {
          ok: true,
          applied,
          duplicates,
          dropped,
          lastSeq: session.lastInputSeq,
          ...(pong ? { pong } : {}),
        },
        200,
      );
    }

    if (parsed.kind === 'session_stream') {
      const { stream } = attachStreamToSession(session, parsed.resume, caller.signal);
      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': DESKTOP_STREAM_CONTENT_TYPE,
          'cache-control': 'private, no-store',
        },
      });
    }

    // Full-duplex channel: POST /api/yuri/desktop/sessions/:sessionId/channel
    const { stream, downlinkId, transport } = attachStreamToSession(session, parsed.resume, caller.signal);

    if (request.body) {
      const reader = request.body.getReader();
      const decoder = createDesktopFrameDecoder();
      void (async () => {
        try {
          while (!session.closed && session.downlink?.id === downlinkId) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            const frames = decoder.push(value);
            for (const frame of frames) {
              if (session.closed || session.downlink?.id !== downlinkId) break;
              if (frame.kind !== 'json') {
                teardownSession(session, 'invalid_message', 1008);
                return;
              }
              let parsedPayload: unknown;
              try {
                parsedPayload = decodeJsonFramePayload(frame.payload);
              } catch {
                teardownSession(session, 'invalid_message', 1008);
                return;
              }
              const envelope = parseInputEnvelope(parsedPayload);
              if (!envelope) {
                teardownSession(session, 'invalid_message', 1008);
                return;
              }
              const outcome = await applyInputEnvelope(session, envelope);
              if (outcome.status === 'clipboard_denied') {
                transport.send(JSON.stringify({ type: 'error', code: 'clipboard_denied' }));
              } else if (outcome.status === 'invalid') {
                teardownSession(session, 'invalid_message', 1008);
                return;
              } else if (outcome.status === 'closed') {
                return;
              }
            }
          }
        } catch {
          // Transport read error or abort on uplink; detach downlink cleanly
        } finally {
          reader.releaseLock();
          const revoked = session.authoritySignal.aborted || shutdown.signal.aborted;
          detachDownlink(session, downlinkId, revoked);
        }
      })();
    }

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': DESKTOP_STREAM_CONTENT_TYPE,
        'cache-control': 'private, no-store',
      },
    });
  };

  // Publish 'desktop' service on Tandem network with current capability hint
  const selfName = options.selfName?.trim() || os.hostname() || network.self.deviceId;
  const initialCap = remoteDesktop.getCapability();
  const unpublish = network.publish(
    DESKTOP_SERVICE,
    {
      protocol: 2,
      framing: DESKTOP_FRAMING,
      name: selfName,
      deviceId: network.self.deviceId,
      instanceId: network.self.instanceId,
      supported: initialCap.supported,
      enabled: initialCap.enabled,
      ...(initialCap.platform ? { platform: initialCap.platform } : {}),
      ...(initialCap.protocolVersion !== undefined ? { protocolVersion: initialCap.protocolVersion } : {}),
      ...(initialCap.codecs ? { codecs: initialCap.codecs } : {}),
      ...(initialCap.virtualDisplay !== undefined ? { virtualDisplay: initialCap.virtualDisplay } : {}),
      clipboardChunks: true,
    },
    remoteHandler,
  );

  const syncRemoteOffers = async (forceRefresh: boolean): Promise<readonly Offer[]> => {
    const current = listRemoteDesktops();
    if (!forceRefresh && current.length > 0) return current;
    const syncable = network as Network & { syncService?: (service: string) => Promise<readonly Offer[]> };
    if (typeof syncable.syncService === 'function') {
      try {
        await syncable.syncService(DESKTOP_SERVICE);
      } catch {
        // Return whatever valid offers exist locally without crashing discovery
      }
    }
    return listRemoteDesktops();
  };

  const toOfferView = (offer: Offer): SwarmDesktopOfferView => {
    const meta = offer.metadata;
    const rawName = typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : offer.deviceId;
    const codecs = Array.isArray(meta.codecs)
      ? meta.codecs.filter((c): c is string => typeof c === 'string' && c.length > 0)
      : undefined;
    return {
      id: offer.id,
      hostId: swarmDesktopHostId(offer.deviceId, offer.instanceId),
      deviceId: offer.deviceId,
      instanceId: offer.instanceId,
      service: DESKTOP_SERVICE,
      name: rawName,
      revision: offer.revision,
      expiresAt: offer.expiresAt,
      supported: meta.supported !== false,
      enabled: meta.enabled !== false,
      ...(typeof meta.platform === 'string' && meta.platform ? { platform: meta.platform } : {}),
      ...(typeof meta.protocolVersion === 'number' && Number.isFinite(meta.protocolVersion)
        ? { protocolVersion: meta.protocolVersion }
        : {}),
      ...(codecs ? { codecs } : {}),
      ...(typeof meta.virtualDisplay === 'boolean' ? { virtualDisplay: meta.virtualDisplay } : {}),
      metadata: meta,
    };
  };

  const resolvePinnedOffer = async (deviceId: string, instanceId: string): Promise<Offer | null> => {
    const matchFrom = (offers: readonly Offer[]) => {
      const matching = offers.filter((o) => o.deviceId === deviceId && o.instanceId === instanceId);
      if (matching.length === 0) return null;
      matching.sort((a, b) => b.expiresAt - a.expiresAt || b.revision.localeCompare(a.revision));
      return matching[0]!;
    };
    const cached = matchFrom(listRemoteDesktops());
    if (cached) return cached;
    return matchFrom(await syncRemoteOffers(true));
  };

  const mapProxyNetworkError = (error: unknown): Response => {
    if (isSwarmNetworkError(error)) {
      if (error.code === 'denied' || error.code === 'revoked') {
        return noStoreJson({ code: error.code === 'revoked' ? 'access_revoked' : 'forbidden' }, 403);
      }
      if (error.code === 'stale_offer') {
        return noStoreJson({ code: 'stale_offer' }, 409);
      }
      if (error.code === 'cancelled') {
        return noStoreJson({ code: 'cancelled' }, 499);
      }
      if (error.code === 'delivery_unknown') {
        return noStoreJson({ code: 'delivery_unknown' }, 502);
      }
      return noStoreJson({ code: 'target_unavailable' }, 503);
    }
    return noStoreJson({ code: 'connection_failed' }, 502);
  };

  // Local owner-only HTTP routes mounted under /api/yuri/swarm/desktop/*
  const localHandle: Handler = async (request: Request, caller: Caller): Promise<Response> => {
    if (closed || shutdown.signal.aborted) {
      return noStoreJson({ code: 'desktop_closed' }, 503);
    }
    const url = new URL(request.url, 'http://local');
    const method = request.method.toUpperCase();
    const pathname = url.pathname;

    if (pathname === '/api/yuri/swarm/desktop/status' && method === 'GET') {
      const cap = remoteDesktop.getCapability();
      return noStoreJson({
        capability: cap,
        activeSession: getActiveSession(),
        clipboardGrants: Object.fromEntries(
          [...clipboardGrants.entries()].filter(([, allowed]) => allowed),
        ),
      });
    }

    if (pathname === '/api/yuri/swarm/desktop/offers' && method === 'GET') {
      const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
      const offers = await syncRemoteOffers(refresh);
      const deduped = new Map<string, Offer>();
      for (const offer of offers) {
        const key = `${offer.deviceId}:${offer.instanceId}`;
        const prev = deduped.get(key);
        if (!prev || offer.expiresAt > prev.expiresAt || offer.revision > prev.revision) {
          deduped.set(key, offer);
        }
      }
      const views = [...deduped.values()]
        .map(toOfferView)
        .sort((a, b) => a.name.localeCompare(b.name) || a.deviceId.localeCompare(b.deviceId));
      return noStoreJson({ offers: views });
    }

    if (pathname === '/api/yuri/swarm/desktop/permissions' && method === 'PATCH') {
      if (options.authorizeClipboard) return noStoreJson({ code: 'use_device_permissions' }, 409);
      const bodyResult = await readBoundedJsonBody(request);
      if (!bodyResult.ok) return noStoreJson({ code: bodyResult.code }, bodyResult.status);
      const { deviceId, clipboard } = bodyResult.value;
      if (!isValidId(deviceId) || deviceId === network.self.deviceId || typeof clipboard !== 'boolean') {
        return noStoreJson({ code: 'invalid_policy' }, 400);
      }
      setClipboardPermission(deviceId, clipboard);
      return noStoreJson({ deviceId, clipboard }, 200);
    }

    if (pathname === '/api/yuri/swarm/desktop/disconnect' && method === 'POST') {
      if (activeSession && !activeSession.closed) {
        teardownSession(activeSession, 'desktop_ended', 1000);
        return noStoreJson({ disconnected: true }, 200);
      }
      return noStoreJson({ disconnected: false }, 200);
    }

    const proxy = parseLocalTargetProxyRoute(pathname, method, url.searchParams);
    if (proxy) {
      if (proxy.deviceId === network.self.deviceId && proxy.instanceId === network.self.instanceId) {
        return noStoreJson({ code: 'self_control_denied' }, 403);
      }
      const pinnedOffer = await resolvePinnedOffer(proxy.deviceId, proxy.instanceId);
      if (!pinnedOffer) {
        return noStoreJson({ code: 'target_unavailable' }, 404);
      }

      const signal = AbortSignal.any([shutdown.signal, caller.signal, request.signal]);
      const headers = new Headers();
      const contentType = request.headers.get('content-type');
      if (contentType) {
        headers.set('content-type', contentType);
      }

      const init: RequestInit & { duplex?: 'half' } = {
        method: proxy.method,
        headers,
        signal,
      };
      if (proxy.method === 'POST') {
        if (proxy.isStreaming && request.body) {
          init.body = request.body;
          init.duplex = 'half';
        } else if (request.body) {
          init.body = await request.arrayBuffer();
        }
      }

      try {
        const upstream = await network.request(
          [pinnedOffer],
          new Request(`${DESKTOP_HOST_BASE_URL}${proxy.targetPath}`, init),
        );
        return proxy.isStreaming ? bindResponse(upstream, signal) : upstream;
      } catch (error) {
        return mapProxyNetworkError(error);
      }
    }

    return noStoreJson({ code: 'not_found' }, 404);
  };

  function setClipboardPermission(deviceId: string, allowed: boolean): void {
    if (!isValidId(deviceId) || deviceId === network.self.deviceId) return;
    if (allowed) {
      clipboardGrants.set(deviceId, true);
    } else {
      clipboardGrants.delete(deviceId);
    }
    if (activeSession && !activeSession.closed && activeSession.principal.deviceId === deviceId) {
      activeSession.clipboardGranted = activeSession.requestedClipboard && allowed;
    }
  }

  function getClipboardPermission(deviceId: string): boolean {
    return clipboardGrants.get(deviceId) === true;
  }

  function getActiveSession(): SwarmDesktopActiveInfo | null {
    const s = activeSession;
    if (!s || s.closed) return null;
    return {
      sessionId: s.sessionId,
      deviceId: s.principal.deviceId,
      instanceId: s.principal.instanceId,
      clipboardAllowed: s.clipboardGranted,
      connectedAt: s.createdAt,
      streamAttached: Boolean(s.downlink),
      lastInputSeq: s.lastInputSeq,
    };
  }

  function disconnectDevice(deviceId: string): void {
    if (!deviceId) return;
    if (activeSession && !activeSession.closed && activeSession.principal.deviceId === deviceId) {
      teardownSession(activeSession, 'authentication_required', 4001);
    }
  }

  function listRemoteDesktops(): readonly Offer[] {
    const current = now();
    return network.list(DESKTOP_SERVICE).filter(
      (offer) =>
        offer.service === DESKTOP_SERVICE &&
        offer.instanceId !== network.self.instanceId &&
        (offer.expiresAt === 0 || offer.expiresAt > current),
    );
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    shutdown.abort();
    if (activeSession && !activeSession.closed) {
      teardownSession(activeSession, 'desktop_ended', 1001);
    }
    try {
      unpublish();
    } catch {
      // Ignore unpublish errors during shutdown
    }
  }

  return {
    handle: localHandle,
    setClipboardPermission,
    getClipboardPermission,
    isClipboardAllowed: evaluateHostClipboardPolicy,
    getActiveSession,
    disconnectDevice,
    listRemoteDesktops,
    close,
  };
}
