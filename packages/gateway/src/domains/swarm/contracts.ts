/** Verified by the transport. Never construct a principal from an HTTP payload. */
export type Identity = {
  issuerId: string;
  accountId: string;
  networkId: string;
  appId: string;
  deviceId: string;
  instanceId: string;
};

export type Offer = {
  id: string;
  service: string;
  instanceId: string;
  deviceId: string;
  revision: string;
  expiresAt: number;
  metadata: Record<string, unknown>;
};

export type Caller = { principal: Identity; signal: AbortSignal };
export type Handler = (request: Request, caller: Caller) => Promise<Response>;
export type Publication = (() => void) & { update?(metadata: Record<string, unknown>): Promise<void> };

export interface Network {
  self: Identity;
  /** Local service frames since this network opened, including unfinished streams. */
  trafficSample?(): { epoch: string; at: number; sent: number; received: number; active: number };
  list(service: string): readonly Offer[];
  syncService?(service: string): Promise<readonly Offer[]>;
  publish(service: string, metadata: Record<string, unknown>, handler: Handler): Publication;
  /** Report the established path before business dispatch, independently of peer-supplied response metadata. */
  request(eligible: readonly Offer[], request: Request, onRoute?: (transport: 'local' | 'direct' | 'relay') => void): Promise<Response>;
}

export type Mutation = { key: string; value: string | null };

export interface Replica {
  scopes?(): readonly string[];
  get(scope: string, key: string): readonly (string | null)[];
  scan(scope: string, prefix: string): Iterable<[string, readonly (string | null)[]]>;
  write(scope: string, changes: readonly Mutation[]): Promise<void>;
  vector(scope: string): Record<string, number>;
  subscribe(listener: (scope: string, keys: readonly string[]) => void): () => void;
}

export type Context = { network: Network; replica: Replica; dataDir: string };
export type Feature = { handle: Handler; close(): void | Promise<void> };
