/** Layer 1: the signed `host-control` socket plus one `host-data` socket per connected client. */
import type { NativeEngineService } from '../../core/native-engine.ts';
import { dialUpstreamSocket, type DialUpstreamSocket, type UpstreamSocket } from '../realtime/upstream-ws.ts';
import { createOutboundFrameBatcher, decodeFrameBatch } from './batch.ts';
import { createHostHandshake, RelayCloseCode, type FrameDecryptor, type FrameEncryptor } from './e2ee.ts';
import type { RelayIdentity } from './identity.ts';
import { createTunnelHost, type TunnelHostDeps } from './tunnel-host.ts';

const RECONNECT_DELAY_MS = 3000;
const MAX_RECONNECT_DELAY_MS = 60_000;
const CONTROL_REPLACED = 4001;
const OPEN_TIMEOUT_MS = 15_000;
const DATA_IDLE_TIMEOUT_MS = 90_000;
// Standard WebSocket clients expose no pong event, so a silent control socket is recycled.
const CONTROL_RECYCLE_MS = 10 * 60_000;
const SWEEP_INTERVAL_MS = 30_000;

export interface RelayStatus {
  readonly state: string;
  readonly lastError: string | null;
  readonly connectedClients: number;
}

/** Dial URLs carry signatures; they must never reach `lastError` or logs. */
export const sanitizeRelayErrorMessage = (value: unknown): string =>
  String(value ?? '').replace(/(token|sig|pk|grant)=[^&\s'"]+/gi, '$1=[REDACTED]');

export interface RelayHostClientDeps {
  readonly engine: NativeEngineService;
  readonly relayUrl: string;
  readonly identity: RelayIdentity;
  readonly getLocalPort: () => number;
  readonly authorizeRequest: TunnelHostDeps['authorizeRequest'];
  readonly onStatus: (status: RelayStatus) => void;
  readonly shouldStandBy: (replacedAt: number | null, previousSync: number | null) => boolean;
  readonly dial?: DialUpstreamSocket;
  readonly fetch?: typeof fetch;
}

export function startRelayHostClient(deps: RelayHostClientDeps) {
  const dial = deps.dial ?? dialUpstreamSocket;
  const dataSockets = new Map<string, { close: (code?: number, reason?: string) => void; lastActivityAt: number }>();
  let control: UpstreamSocket | null = null;
  let controlAliveAt = Date.now();
  let syncedAt: number | null = null;
  let retryDelay = RECONNECT_DELAY_MS;
  let reconnect: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let state = 'connecting';
  let lastError: string | null = null;

  const status = (): RelayStatus => ({ state, lastError, connectedClients: dataSockets.size });
  const emit = () => deps.onStatus(status());

  const socketUrl = (role: string, connectionId?: string) => {
    const url = new URL(deps.relayUrl);
    const auth = deps.identity.signRelayAuth(role, connectionId);
    url.searchParams.set('v', '1');
    url.searchParams.set('role', role);
    url.searchParams.set('serverId', deps.identity.serverId);
    if (connectionId) url.searchParams.set('connectionId', connectionId);
    url.searchParams.set('ts', String(auth.ts));
    url.searchParams.set('sig', auth.sig);
    url.searchParams.set('pk', auth.pk);
    return url.toString();
  };

  const openData = (connectionId: string) => {
    if (stopped || dataSockets.has(connectionId)) return;
    const handshake = createHostHandshake(deps.engine, deps.identity.hostEncPrivateJwk);
    let socket: UpstreamSocket | null = null;
    let channel: { encryptor: FrameEncryptor; decryptor: FrameDecryptor; batch: boolean } | null = null;
    let tunnel: ReturnType<typeof createTunnelHost> | null = null;
    let batcher: ReturnType<typeof createOutboundFrameBatcher> | null = null;
    // Both chains preserve wire order, which the strictly increasing counters depend on.
    let inbound: Promise<void> = Promise.resolve();
    let outbound: Promise<void> = Promise.resolve();

    const teardown = (code?: number, reason?: string) => {
      if (dataSockets.get(connectionId) !== entry) return;
      dataSockets.delete(connectionId);
      clearTimeout(openTimer);
      batcher?.dispose();
      tunnel?.close();
      socket?.close(code, reason);
      emit();
    };
    const entry = { close: teardown, lastActivityAt: Date.now() };
    dataSockets.set(connectionId, entry);
    const openTimer = setTimeout(() => teardown(), OPEN_TIMEOUT_MS);
    openTimer.unref?.();

    const sendEncrypted = (plaintext: Uint8Array) => {
      outbound = outbound
        .then(async () => {
          if (dataSockets.get(connectionId) !== entry || !channel || !socket?.isOpen()) return;
          socket.send(await channel.encryptor.encrypt(plaintext));
        })
        .catch(() => teardown(RelayCloseCode.ChannelFailure, 'send failed'));
    };

    const handle = async (data: string | Uint8Array) => {
      if (dataSockets.get(connectionId) !== entry) return;
      entry.lastActivityAt = Date.now();
      if (typeof data === 'string') {
        const action = await handshake.handleText(data);
        if (action.type === 'send-text') socket!.send(action.text);
        else if (action.type === 'fail') teardown(action.closeCode, action.reason);
        else if (action.type === 'established') {
          channel = action;
          batcher = action.batch ? createOutboundFrameBatcher(sendEncrypted) : null;
          tunnel = createTunnelHost({
            engine: deps.engine,
            connectionId,
            getLocalPort: deps.getLocalPort,
            authorizeRequest: deps.authorizeRequest,
            fetch: deps.fetch,
            dial: deps.dial,
            getBufferedAmount: () => socket?.bufferedAmount?.() ?? 0,
            sendFrame: (frame, immediate) => {
              if (batcher) batcher.enqueue(frame, immediate);
              else sendEncrypted(frame);
              // A low-latency sender must see the encrypted socket's actual backlog.
              if (immediate) return outbound;
            },
          });
          socket!.send(action.replyText);
        }
        return;
      }
      if (!channel || !tunnel) return teardown(RelayCloseCode.ChannelFailure, 'binary frame before handshake');
      let plaintext: Uint8Array;
      try {
        plaintext = await channel.decryptor.decrypt(data);
      } catch {
        return teardown(RelayCloseCode.ChannelFailure, 'frame decryption failed');
      }
      try {
        for (const frame of channel.batch ? decodeFrameBatch(plaintext) : [plaintext]) await tunnel.handleFrame(frame);
      } catch {
        console.warn(`[relay] tunnel frame handling failed connectionId=${connectionId}`);
      }
    };

    try {
      socket = dial(socketUrl('host-data', connectionId), { headers: {} }, {
        open: () => {
          clearTimeout(openTimer);
          emit();
        },
        message: (data) => {
          inbound = inbound.then(() => handle(data)).catch(() => teardown(RelayCloseCode.ChannelFailure, 'internal error'));
        },
        close: () => teardown(),
      });
    } catch (error) {
      console.warn(`[relay] host-data dial failed: ${sanitizeRelayErrorMessage((error as Error).message)}`);
      teardown();
    }
  };

  const onControlMessage = (raw: string) => {
    let message: { type?: unknown; connectionId?: unknown; connectionIds?: unknown };
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message?.type === 'sync' && Array.isArray(message.connectionIds)) {
      syncedAt ??= Date.now();
      const wanted = new Set(message.connectionIds.filter((id): id is string => typeof id === 'string' && id !== ''));
      for (const [id, entry] of [...dataSockets]) if (!wanted.has(id)) entry.close();
      for (const id of wanted) openData(id);
    } else if (message?.type === 'connected' && typeof message.connectionId === 'string') {
      openData(message.connectionId);
    } else if (message?.type === 'disconnected' && typeof message.connectionId === 'string') {
      dataSockets.get(message.connectionId)?.close();
    }
  };

  const scheduleReconnect = (code?: number) => {
    if (stopped || reconnect) return;
    const closedAt = Date.now();
    const previousSync = syncedAt;
    if (previousSync !== null && closedAt - previousSync >= SWEEP_INTERVAL_MS) retryDelay = RECONNECT_DELAY_MS;
    syncedAt = null;
    const delay = retryDelay;
    retryDelay = Math.min(MAX_RECONNECT_DELAY_MS, delay * 2);
    state = 'reconnecting';
    emit();
    reconnect = setTimeout(() => {
      reconnect = null;
      // The replacement's initial sync can arrive after our close event.
      if (deps.shouldStandBy(code === CONTROL_REPLACED ? closedAt : null, previousSync)) {
        state = 'standby';
        emit();
        return;
      }
      connect();
    }, delay);
    reconnect.unref?.();
  };

  const connect = () => {
    if (stopped) return;
    controlAliveAt = Date.now();
    let socket: UpstreamSocket;
    try {
      socket = dial(socketUrl('host-control'), { headers: {} }, {
        open: () => {
          if (control !== socket) return;
          state = 'connected';
          lastError = null;
          controlAliveAt = Date.now();
          emit();
        },
        message: (data) => {
          if (control !== socket || typeof data !== 'string') return;
          controlAliveAt = Date.now();
          onControlMessage(data);
        },
        close: (code, reason) => {
          if (control !== socket) return;
          control = null;
          if (code && code !== 1000) lastError = sanitizeRelayErrorMessage(`control socket closed (${code}${reason ? `: ${reason}` : ''})`);
          // Data sockets ride their own connections and survive the relay's control grace window.
          scheduleReconnect(code);
        },
      });
    } catch (error) {
      lastError = sanitizeRelayErrorMessage((error as Error).message);
      return scheduleReconnect();
    }
    control = socket;
  };

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const entry of [...dataSockets.values()]) {
      if (now - entry.lastActivityAt > DATA_IDLE_TIMEOUT_MS) entry.close(1000, 'client idle timeout');
    }
    if (!control) return;
    if (now - controlAliveAt > (control.isOpen() ? CONTROL_RECYCLE_MS : OPEN_TIMEOUT_MS)) {
      const stale = control;
      control = null;
      stale.close(1000, 'recycle');
      scheduleReconnect();
    } else if (control.isOpen()) {
      control.ping?.();
    }
  }, SWEEP_INTERVAL_MS);
  sweep.unref?.();

  connect();

  return {
    getStatus: status,
    syncedAt: () => syncedAt,
    resume(removed: boolean) {
      if (state !== 'standby') return;
      // Let the previous control reconnect first so a brief outage doesn't restart the race.
      retryDelay = removed ? RECONNECT_DELAY_MS : 2 * RECONNECT_DELAY_MS;
      scheduleReconnect();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(sweep);
      if (reconnect) clearTimeout(reconnect);
      for (const entry of [...dataSockets.values()]) entry.close(1000, 'host stopping');
      const socket = control;
      control = null;
      syncedAt = null;
      socket?.close(1000, 'host stopping');
      state = 'disabled';
      emit();
    },
  };
}
