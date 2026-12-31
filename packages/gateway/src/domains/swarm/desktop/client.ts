import type { RemoteDesktopClientMessage } from '../../ops/remote-desktop.ts';
import type { Network, Offer } from '../contracts.ts';
import {
  createDesktopFrameDecoder,
  decodeJsonFramePayload,
  DESKTOP_HOST_BASE_URL,
  DESKTOP_PATHS,
  DESKTOP_SERVICE,
  DESKTOP_STREAM_CONTENT_TYPE,
  encodeDesktopFrame,
  isPlainObject,
  type SwarmDesktopCapability,
  type SwarmDesktopInputResult,
  type SwarmDesktopSessionCreated,
} from './protocol.ts';

export type SwarmDesktopClientMode = 'split' | 'channel';

export interface CreateDesktopClientOptions {
  /** Transport mode: 'channel' (single full-duplex stream) or 'split' (GET stream + POST input). Default: 'channel'. */
  readonly mode?: SwarmDesktopClientMode;
  /** Request clipboard authorization (still subject to host-side separate clipboard permission). Default: false. */
  readonly clipboard?: boolean;
  /** Optional v2 hello payload delivered at session creation for 0-RTT startup. */
  readonly hello?: Extract<RemoteDesktopClientMessage, { type: 'hello' }>;
  /** Called for each JSON control signal received from host (ready, stats, transport, clipboard, pong, error, ...). */
  readonly onSignal?: (signal: Record<string, unknown>) => void;
  /** Called for each raw binary frame received from host (YR H.264/HEVC access unit or JPEG bytes). */
  readonly onFrame?: (frame: Uint8Array) => void;
  /** Called when the current downlink stream ends (e.g. network drop or host close). */
  readonly onStreamClosed?: (reason?: string) => void;
  /** Optional AbortSignal for initial connection. */
  readonly signal?: AbortSignal;
}

export interface SwarmRemoteDesktopClient {
  readonly sessionId: string;
  readonly target: Offer;
  readonly clipboardAllowed: boolean;
  readonly reattachGraceMs: number;
  readonly mode: SwarmDesktopClientMode;
  sendInput(message: RemoteDesktopClientMessage): Promise<SwarmDesktopInputResult | void>;
  sendInputs(messages: readonly RemoteDesktopClientMessage[]): Promise<SwarmDesktopInputResult | void>;
  /** Drop the current downlink/uplink transport stream without closing the server session (e.g. before path switch). */
  disconnectStream(): void;
  /** Reattach the media/control stream to the SAME pinned target & sessionId (?resume=1), triggering keyframe recovery. */
  resume(freshOffer?: Offer, signal?: AbortSignal): Promise<void>;
  /** Immediately close the remote desktop session (DELETE /sessions/:sessionId -> releases keys & locks screen). */
  close(): Promise<void>;
  readonly closed: boolean;
}

export class SwarmDesktopClientError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message?: string) {
    super(message ?? `Swarm desktop error: ${code} (HTTP ${status})`);
    this.name = 'SwarmDesktopClientError';
    this.code = code;
    this.status = status;
  }
}

async function readErrorCode(response: Response): Promise<string> {
  try {
    const parsed = (await response.json()) as unknown;
    if (isPlainObject(parsed) && typeof parsed.code === 'string' && parsed.code) {
      return parsed.code;
    }
  } catch {
    // ignore non-json error body
  }
  return `http_${response.status}`;
}

export async function getRemoteDesktopCapability(
  network: Network,
  target: Offer,
  signal?: AbortSignal,
): Promise<SwarmDesktopCapability> {
  if (target.service !== DESKTOP_SERVICE) {
    throw new SwarmDesktopClientError('invalid_target', 400, `Expected '${DESKTOP_SERVICE}' offer, got '${target.service}'`);
  }
  const res = await network.request(
    [target],
    new Request(`${DESKTOP_HOST_BASE_URL}${DESKTOP_PATHS.capability}`, {
      method: 'GET',
      signal,
    }),
  );
  if (!res.ok) {
    throw new SwarmDesktopClientError(await readErrorCode(res), res.status);
  }
  return (await res.json()) as SwarmDesktopCapability;
}

export async function createDesktopClient(
  network: Network,
  target: Offer,
  options: CreateDesktopClientOptions = {},
): Promise<SwarmRemoteDesktopClient> {
  if (target.service !== DESKTOP_SERVICE) {
    throw new SwarmDesktopClientError('invalid_target', 400, `Expected '${DESKTOP_SERVICE}' offer, got '${target.service}'`);
  }

  const mode: SwarmDesktopClientMode = options.mode ?? 'channel';
  let pinnedOffer = target;
  let closed = false;
  let nextSeq = 0;

  const createBody: Record<string, unknown> = {};
  if (options.clipboard !== undefined) createBody.clipboard = options.clipboard;
  if (options.hello !== undefined) createBody.hello = options.hello;

  const createRes = await network.request(
    [pinnedOffer],
    new Request(`${DESKTOP_HOST_BASE_URL}${DESKTOP_PATHS.sessions}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(createBody),
      signal: options.signal,
    }),
  );
  if (!createRes.ok) {
    throw new SwarmDesktopClientError(await readErrorCode(createRes), createRes.status);
  }

  const created = (await createRes.json()) as SwarmDesktopSessionCreated;
  const sessionId = created.sessionId;

  let streamAbort: AbortController | null = null;
  let uplinkController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let activeGeneration = 0;

  const closeCurrentStream = () => {
    activeGeneration += 1;
    const ctrl = uplinkController;
    uplinkController = null;
    if (ctrl) {
      try {
        ctrl.close();
      } catch {
        // Ignore already closed uplink
      }
    }
    const abort = streamAbort;
    streamAbort = null;
    if (abort && !abort.signal.aborted) {
      abort.abort();
    }
  };

  const pumpResponseStream = (body: ReadableStream<Uint8Array>, generation: number) => {
    const reader = body.getReader();
    const decoder = createDesktopFrameDecoder();
    void (async () => {
      let reason = 'eof';
      try {
        while (!closed && generation === activeGeneration) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const frames = decoder.push(value);
          for (const frame of frames) {
            if (closed || generation !== activeGeneration) break;
            if (frame.kind === 'json') {
              try {
                const parsed = decodeJsonFramePayload(frame.payload);
                if (isPlainObject(parsed)) {
                  options.onSignal?.(parsed);
                }
              } catch {
                // Ignore malformed JSON frame
              }
            } else {
              options.onFrame?.(frame.payload);
            }
          }
        }
      } catch (err) {
        reason = err instanceof Error ? err.message : 'stream_error';
      } finally {
        reader.releaseLock();
        if (generation === activeGeneration) {
          const ctrl = uplinkController;
          uplinkController = null;
          if (ctrl) {
            try {
              ctrl.close();
            } catch {
              // ignore
            }
          }
          options.onStreamClosed?.(reason);
        }
      }
    })();
  };

  const openStream = async (resume: boolean, signal?: AbortSignal): Promise<void> => {
    closeCurrentStream();
    const generation = activeGeneration;
    const abort = new AbortController();
    streamAbort = abort;

    const combinedSignal = signal ? AbortSignal.any([abort.signal, signal]) : abort.signal;
    let response: Response;

    if (mode === 'channel') {
      const uplink = new ReadableStream<Uint8Array>({
        start(ctrl) {
          if (generation === activeGeneration) {
            uplinkController = ctrl;
          } else {
            ctrl.close();
          }
        },
        cancel() {
          if (generation === activeGeneration) {
            uplinkController = null;
          }
        },
      });
      const reqInit: RequestInit & { duplex?: 'half' } = {
        method: 'POST',
        headers: { 'content-type': DESKTOP_STREAM_CONTENT_TYPE },
        body: uplink,
        duplex: 'half',
        signal: combinedSignal,
      };
      response = await network.request(
        [pinnedOffer],
        new Request(`${DESKTOP_HOST_BASE_URL}${DESKTOP_PATHS.sessionChannel(sessionId, resume)}`, reqInit),
      );
    } else {
      response = await network.request(
        [pinnedOffer],
        new Request(`${DESKTOP_HOST_BASE_URL}${DESKTOP_PATHS.sessionStream(sessionId, resume)}`, {
          method: 'GET',
          signal: combinedSignal,
        }),
      );
    }

    if (!response.ok || !response.body) {
      closeCurrentStream();
      throw new SwarmDesktopClientError(await readErrorCode(response), response.status);
    }

    pumpResponseStream(response.body, generation);
  };

  try {
    await openStream(false, options.signal);
  } catch (err) {
    // Clean up newly created server session if initial stream attach failed
    void network
      .request(
        [pinnedOffer],
        new Request(`${DESKTOP_HOST_BASE_URL}${DESKTOP_PATHS.sessionDelete(sessionId)}`, { method: 'DELETE' }),
      )
      .catch(() => {});
    throw err;
  }

  async function sendInputs(messages: readonly RemoteDesktopClientMessage[]): Promise<SwarmDesktopInputResult | void> {
    if (closed) throw new SwarmDesktopClientError('session_closed', 410);
    if (messages.length === 0) return;

    const envelopes = messages.map((message) => ({ seq: ++nextSeq, message }));

    if (mode === 'channel') {
      const ctrl = uplinkController;
      if (!ctrl) {
        throw new SwarmDesktopClientError('stream_detached', 503, 'Desktop channel stream is detached; call resume()');
      }
      for (const envelope of envelopes) {
        ctrl.enqueue(encodeDesktopFrame('json', JSON.stringify(envelope)));
      }
      return;
    }

    const body = envelopes.length === 1 ? envelopes[0] : { inputs: envelopes };
    const res = await network.request(
      [pinnedOffer],
      new Request(`${DESKTOP_HOST_BASE_URL}${DESKTOP_PATHS.sessionInput(sessionId)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
    if (!res.ok) {
      throw new SwarmDesktopClientError(await readErrorCode(res), res.status);
    }
    return (await res.json()) as SwarmDesktopInputResult;
  }

  return {
    sessionId,
    get target() {
      return pinnedOffer;
    },
    clipboardAllowed: created.clipboardAllowed,
    reattachGraceMs: created.reattachGraceMs,
    mode,
    sendInput(message) {
      return sendInputs([message]);
    },
    sendInputs,
    disconnectStream() {
      closeCurrentStream();
    },
    async resume(freshOffer?: Offer, signal?: AbortSignal) {
      if (closed) throw new SwarmDesktopClientError('session_closed', 410);
      if (freshOffer) {
        if (
          freshOffer.service !== DESKTOP_SERVICE ||
          freshOffer.deviceId !== pinnedOffer.deviceId ||
          freshOffer.instanceId !== pinnedOffer.instanceId
        ) {
          throw new SwarmDesktopClientError(
            'target_mismatch',
            409,
            'Cannot resume a desktop session on a different target device or instance',
          );
        }
        pinnedOffer = freshOffer;
      }
      await openStream(true, signal);
    },
    async close() {
      if (closed) return;
      closed = true;
      closeCurrentStream();
      try {
        await network.request(
          [pinnedOffer],
          new Request(`${DESKTOP_HOST_BASE_URL}${DESKTOP_PATHS.sessionDelete(sessionId)}`, {
            method: 'DELETE',
          }),
        );
      } catch {
        // Ignore teardown transport errors when peer is already unreachable or revoked
      }
    },
    get closed() {
      return closed;
    },
  };
}
