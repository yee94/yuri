import type { RelayTunnelClient } from './tunnel-client';

export interface RelayRuntimeDescriptor {
  relayUrl: string;
  serverId: string;
  hostEncPubJwk: JsonWebKey;
  grant?: string;
}

let activeTunnel: RelayTunnelClient | null = null;
let activeDescriptor: RelayRuntimeDescriptor | null = null;

export const getActiveRelayTunnel = (): RelayTunnelClient | null => activeTunnel;

/** Active relay descriptor, or null when not in relay mode. */
export const getActiveRelayDescriptor = (): RelayRuntimeDescriptor | null => activeDescriptor;

export const isRelayModeActive = (): boolean => activeTunnel !== null;

/** True when the E2EE tunnel is up. Event-pipeline `isConnected` can still be false while the multiplexed event WS is reconnecting; HTTP send still works. */
export const isRelayTransportReady = (): boolean => activeTunnel?.getStatus().state === 'connected';

/** Injects an in-memory transport for runtime contract tests. No endpoint can create a tunnel. */
export const adoptRelayTunnel = (descriptor: RelayRuntimeDescriptor, client: RelayTunnelClient): void => {
  if (activeTunnel === client) return;
  activeTunnel?.close();
  activeDescriptor = descriptor;
  activeTunnel = client;
};

export const deactivateRelayTunnel = (): void => {
  activeTunnel?.close();
  activeTunnel = null;
  activeDescriptor = null;
};
