/** Keep revocation effective after the handler has returned headers, even for sources that ignore request abort. */
export function bindResponse(response: Response, signal: AbortSignal): Response {
  if (!response.body) return response;
  const reader = response.body.getReader();
  let detach: () => void;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const abort = () => {
        controller.error(signal.reason);
        void reader.cancel(signal.reason).catch(() => {});
      };
      detach = () => signal.removeEventListener('abort', abort);
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    },
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (signal.aborted) return;
        if (!chunk.done) return controller.enqueue(chunk.value);
        detach();
        controller.close();
      } catch (error) {
        detach();
        controller.error(error);
      }
    },
    cancel(reason) {
      detach();
      return reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
  return new Response(stream, { headers: response.headers, status: response.status, statusText: response.statusText });
}
