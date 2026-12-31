import {
  ProviderDispatchError,
  type ProviderCapabilityGap,
  type ProviderFetchInit,
  type ProviderOpenRequest,
  type ProviderOpenResult,
  type ProviderService,
  type ProviderTransport,
} from './types.ts';

export interface ProviderSlot {
  /** Stable ProviderTransport proxy safe to inject at Gateway startup before Swarm attaches. */
  readonly transport: ProviderTransport;
  /** Mounts, switches, or unmounts the active ProviderService. Aborts in-flight calls on old provider. */
  readonly setProvider: (service: ProviderService | ProviderTransport | null) => void;
  readonly getProvider: () => ProviderService | ProviderTransport | null;
  readonly isAttached: () => boolean;
  readonly onChange: (listener: (service: ProviderService | ProviderTransport | null) => void) => () => void;
}

/**
 * Wraps a streaming Response so its active-call AbortController stays tracked until the
 * response body finishes, errors, or is cancelled — ensuring `setProvider(null | next)`
 * immediately tears down stale streams belonging to the previous provider.
 */
function wrapTrackedResponse(
  response: Response,
  slotAbort: AbortController,
  release: () => void,
): Response {
  if (!response.body) {
    release();
    return response;
  }
  const reader = response.body.getReader();
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    slotAbort.signal.removeEventListener('abort', onSlotAbort);
    release();
  };
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const onSlotAbort = () => {
    const reason =
      slotAbort.signal.reason instanceof Error
        ? slotAbort.signal.reason
        : new ProviderDispatchError('cancelled', 499, 'Swarm provider transport switched or detached');
    try {
      streamController?.error(reason);
    } catch {
      // Controller may already be closed/errored
    }
    void reader.cancel(reason).catch(() => {});
    finish();
  };
  slotAbort.signal.addEventListener('abort', onSlotAbort, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      if (slotAbort.signal.aborted) {
        onSlotAbort();
      }
    },
    async pull(controller) {
      if (slotAbort.signal.aborted) {
        onSlotAbort();
        return;
      }
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish();
          controller.close();
          return;
        }
        if (value && value.byteLength > 0) {
          controller.enqueue(value);
        }
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason).catch(() => {});
    },
  });

  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * Creates a hot-swappable `ProviderTransport` proxy for Gateway assembly (`server.ts` / `features.ts`).
 *
 * - While detached (`null`), `hasBinding` returns `false`, `resolveProviderIdByUrl` returns `null`,
 *   and capability gaps reported at startup are buffered and replayed once a provider mounts.
 * - Switching or detaching via `setProvider(next)` immediately aborts every in-flight request and
 *   active stream issued against the previous provider.
 */
export function createProviderSlot(): ProviderSlot {
  let current: ProviderService | ProviderTransport | null = null;
  const activeCalls = new Set<AbortController>();
  const bufferedGaps = new Map<string, Omit<ProviderCapabilityGap, 'reportedAt'>>();
  const listeners = new Set<(service: ProviderService | ProviderTransport | null) => void>();

  const abortActiveCalls = () => {
    if (activeCalls.size === 0) return;
    const stale = [...activeCalls];
    activeCalls.clear();
    const reason = new ProviderDispatchError('cancelled', 499, 'Swarm provider transport switched or detached');
    for (const ac of stale) {
      if (!ac.signal.aborted) ac.abort(reason);
    }
  };

  const open = async (input: ProviderOpenRequest): Promise<ProviderOpenResult> => {
    const active = current;
    if (!active) {
      throw new ProviderDispatchError('unavailable', 503, 'Swarm provider transport is not attached');
    }
    const slotAbort = new AbortController();
    activeCalls.add(slotAbort);
    const release = () => {
      activeCalls.delete(slotAbort);
    };
    const signal = input.signal ? AbortSignal.any([input.signal, slotAbort.signal]) : slotAbort.signal;
    try {
      const result = await active.open({ ...input, signal });
      if (slotAbort.signal.aborted) {
        void result.response.body?.cancel().catch(() => {});
        release();
        throw slotAbort.signal.reason ??
          new ProviderDispatchError('cancelled', 499, 'Swarm provider transport switched or detached');
      }
      const wrappedResponse = wrapTrackedResponse(result.response, slotAbort, release);
      return { ...result, response: wrappedResponse };
    } catch (error) {
      release();
      throw error;
    }
  };

  const fetch = async (
    providerId: string,
    pathAndQuery: string,
    init: ProviderFetchInit = {},
  ): Promise<Response> => {
    const result = await open({
      providerId,
      pathAndQuery,
      method: init.method,
      headers: init.headers,
      body: init.body,
      signal: init.signal ?? undefined,
      requestId: init.requestId,
      attemptId: init.attemptId,
      callId: init.callId,
      projectId: init.projectId,
      sessionId: init.sessionId,
      turnId: init.turnId,
      agent: init.agent,
      model: init.model,
      purpose: init.purpose,
      bindingRevision: init.bindingRevision,
    });
    return result.response;
  };

  const transport: ProviderTransport = {
    open,
    fetch,
    resolveProviderIdByUrl: async (url) => (current ? current.resolveProviderIdByUrl(url) : null),
    relativePathForUrl: async (providerId, requestUrl) => {
      if (current?.relativePathForUrl) return current.relativePathForUrl(providerId, requestUrl);
      const parsed = new URL(requestUrl);
      return `${parsed.pathname || '/'}${parsed.search}`;
    },
    hasBinding: async (providerId) => (current ? current.hasBinding(providerId) : false),
    receipt: async (requestId, attemptId) => (current ? current.receipt(requestId, attemptId) : null),
    reportCapabilityGap: (gap) => {
      const key = `${gap.runtimeKind}\0${gap.instanceId ?? ''}`;
      bufferedGaps.set(key, gap);
      current?.reportCapabilityGap(gap);
    },
  };

  const setProvider = (service: ProviderService | ProviderTransport | null) => {
    if (service === current) return;
    abortActiveCalls();
    current = service;
    if (current) {
      for (const gap of bufferedGaps.values()) {
        current.reportCapabilityGap(gap);
      }
    }
    for (const listener of [...listeners]) {
      try {
        listener(current);
      } catch {
        // Isolate subscriber errors from slot transition
      }
    }
  };

  return {
    transport,
    setProvider,
    getProvider: () => current,
    isAttached: () => current !== null,
    onChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
