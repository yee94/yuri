import type { Network, Offer } from '../contracts.ts';

/** Keep a single hint stream per active source. Progress ticks never go through Folio. */
export function createPeerWatches(network: Network, invalidate: (instance: string) => void) {
  const streams = new Map<string, AbortController>();
  const decoderLimit = 8192;
  async function watch(offer: Offer, controller: AbortController) {
    const { signal } = controller;
    try {
      const response = await network.request([offer], new Request('http://yuri.internal/watch?scope=tasks', { signal }));
      if (signal.aborted || !response.ok || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
        await response.body?.cancel();
        return;
      }
      const reader = response.body?.getReader();
      if (!reader) return;
      const cancel = () => { void reader.cancel().catch(() => {}); };
      signal.addEventListener('abort', cancel, { once: true });
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done || signal.aborted) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() ?? '';
          if (buffer.length > decoderLimit) break;
          if (frames.some(frame => /^event: *(yuri:tasks-changed|resync_required)\r?$/m.test(frame))) invalidate(offer.instanceId);
        }
      } finally {
        signal.removeEventListener('abort', cancel);
        await reader.cancel().catch(() => {});
      }
    } catch {
      // The next snapshot or route change can re-establish the stream.
    } finally {
      if (streams.get(offer.instanceId) === controller) streams.delete(offer.instanceId);
    }
  }
  function reconcile(active: ReadonlyMap<string, Offer>) {
    for (const [instance, controller] of streams) {
      if (active.has(instance)) continue;
      streams.delete(instance);
      controller.abort();
    }
    for (const [instance, offer] of active) {
      if (streams.has(instance)) continue;
      const controller = new AbortController();
      streams.set(instance, controller);
      void watch(offer, controller);
    }
  }
  return { reconcile, close: () => reconcile(new Map()) };
}
