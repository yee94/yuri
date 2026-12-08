export interface UpstreamSocket {
  readonly send: (data: string | Uint8Array) => void;
  readonly close: (code?: number, reason?: string) => void;
  readonly isOpen: () => boolean;
  readonly bufferedAmount?: () => number;
  /** Only available on runtimes whose client WebSocket exposes protocol pings (Bun). */
  readonly ping?: () => void;
}

export interface UpstreamSocketEvents {
  readonly open: (protocol: string) => void;
  readonly message: (data: string | Uint8Array) => void;
  /** Fires exactly once, also after a failed dial. */
  readonly close: (code: number, reason: string) => void;
}

export type DialUpstreamSocket = (
  url: string,
  options: { readonly headers: Record<string, string>; readonly protocols?: string[] },
  events: UpstreamSocketEvents,
) => UpstreamSocket;

/** Close codes outside this range cannot be sent by an application. */
export const sendableCloseCode = (code: number): number => (code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000);

/** Both Bun and Node's undici accept `{ headers }` on the WebSocket constructor; the DOM types do not. */
export const dialUpstreamSocket: DialUpstreamSocket = (url, options, events) => {
  const Socket = WebSocket as unknown as new (url: string, init: unknown) => WebSocket;
  const socket = new Socket(url, { headers: options.headers, protocols: options.protocols ?? [] });
  socket.binaryType = 'arraybuffer';
  let closed = false;
  const finish = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    events.close(code, reason);
  };
  socket.addEventListener('open', () => events.open(socket.protocol));
  socket.addEventListener('message', (event: MessageEvent) => {
    events.message(typeof event.data === 'string' ? event.data : new Uint8Array(event.data as ArrayBuffer));
  });
  socket.addEventListener('close', (event: CloseEvent) => finish(event.code, event.reason));
  socket.addEventListener('error', () => {
    if (socket.readyState !== 1) finish(1011, 'upstream socket error');
  });
  return {
    send: (data) => socket.send(data as string),
    close: (code = 1000, reason = '') => {
      try {
        socket.close(sendableCloseCode(code), reason);
      } catch {
        // already closing
      }
    },
    isOpen: () => socket.readyState === 1,
    bufferedAmount: () => socket.bufferedAmount,
    ping: () => (socket as unknown as { ping?: () => void }).ping?.(),
  };
};
