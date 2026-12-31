// Socket-like surface for tunneled WebSockets. Matches exactly what
// packages/ui/src/sync/event-pipeline.ts uses: assignable on* handlers,
// send(), close(), readyState. `wrapBrowserWebSocket` adapts a native
// WebSocket to the same shape so consumers can hold one type for both paths.
export interface RelayTunnelSocketMessageEvent {
  data: string | ArrayBuffer;
}

export interface RelayTunnelSocketCloseEvent {
  code: number;
  reason: string;
}

export interface RelayTunnelWebSocket {
  readonly readyState: number;
  // Native-only hint; the tunnel always delivers binary as ArrayBuffer, so it
  // accepts the setter as a no-op to keep the two socket shapes interchangeable.
  binaryType?: 'blob' | 'arraybuffer';
  onopen: (() => void) | null;
  onmessage: ((event: RelayTunnelSocketMessageEvent) => void) | null;
  onerror: (() => void) | null;
  onclose: ((event: RelayTunnelSocketCloseEvent) => void) | null;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

export const wrapBrowserWebSocket = (ws: WebSocket): RelayTunnelWebSocket => {
  const socket: RelayTunnelWebSocket = {
    get readyState() {
      return ws.readyState;
    },
    get binaryType() {
      return ws.binaryType;
    },
    set binaryType(value) {
      if (value) ws.binaryType = value;
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data) {
      if (ArrayBuffer.isView(data)) {
        ws.send(
          data.buffer instanceof ArrayBuffer
            ? (data as ArrayBufferView<ArrayBuffer>)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice(),
        );
        return;
      }
      ws.send(data);
    },
    close(code, reason) {
      ws.close(code, reason);
    },
  };
  ws.onopen = () => socket.onopen?.();
  ws.onmessage = (event) => {
    const data: unknown = event.data;
    if (typeof data === 'string' || data instanceof ArrayBuffer) {
      socket.onmessage?.({ data });
    }
  };
  ws.onerror = () => socket.onerror?.();
  ws.onclose = (event) => socket.onclose?.({ code: event.code, reason: event.reason });
  return socket;
};

export type RelayTunnelState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error';

export interface RelayTunnelStatus {
  state: RelayTunnelState;
  lastError?: string;
  failureCode?: 'relay_authentication_rejected';
}

export interface RelayTunnelClient {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  openWebSocket(pathWithQuery: string, protocols?: string[], headers?: Record<string, string>): RelayTunnelWebSocket;
  getStatus(): RelayTunnelStatus;
  subscribeStatus(listener: (status: RelayTunnelStatus) => void): () => void;
  close(): void;
}
