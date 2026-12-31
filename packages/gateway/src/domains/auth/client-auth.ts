import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { httpError, optionalString } from './http.ts';
import { writeFileAtomic } from './settings-file.ts';

const TOKEN_PREFIX = 'yuri_client_';
const LEGACY_TOKEN_PREFIX = 'oc_client_';
const MAX_LABEL_LENGTH = 80;
const LAST_USED_WRITE_INTERVAL_MS = 60_000;

export interface PublicClient {
  readonly id: string;
  readonly label: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
  readonly expiresAt: string | null;
  readonly clientKind: string | null;
  readonly authMethod: string | null;
  readonly pairingId: string | null;
  readonly deviceName: string | null;
  readonly devicePlatform: string | null;
  readonly deviceModel: string | null;
  readonly appVersion: string | null;
  readonly usesRelay: boolean;
  readonly lastTransport: 'relay' | 'direct' | null;
}

type StoredClient = { -readonly [K in keyof PublicClient]: PublicClient[K] } & {
  tokenHash: string;
  dedupeKey: string | null;
  relayUrl: string | null;
  labelRenamed?: boolean;
};

export interface CreateClientInput {
  readonly label?: unknown;
  readonly expiresAt?: unknown;
  readonly clientKind?: unknown;
  readonly dedupeKey?: unknown;
  readonly authMethod?: unknown;
  readonly pairingId?: unknown;
  readonly deviceName?: unknown;
  readonly devicePlatform?: unknown;
  readonly deviceModel?: unknown;
  readonly appVersion?: unknown;
  readonly usesRelay?: unknown;
  readonly relayUrl?: unknown;
}

const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

const equalHex = (left: string, right: string) => {
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const timestamp = (value: unknown): string | null => {
  const text = optionalString(value);
  const time = text ? Date.parse(text) : Number.NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};

export const isClientActive = (client: Pick<PublicClient, 'revokedAt' | 'expiresAt' | 'authMethod' | 'pairingId'>): boolean =>
  client.authMethod !== 'pairing' && !client.pairingId && !client.revokedAt && (!client.expiresAt || Date.parse(client.expiresAt) > Date.now());

/** One serialized read-modify-write JSON list file. A read failure other than ENOENT propagates. */
function createListStore<T>(filePath: string, key: string) {
  let queue: Promise<unknown> = Promise.resolve();
  return <R>(work: (entries: T[], save: (next: T[]) => Promise<void>) => R | Promise<R>): Promise<R> => {
    const run = async () => {
      let entries: T[] = [];
      try {
        const parsed = JSON.parse(await fs.readFile(filePath, 'utf8')) as Record<string, unknown>;
        if (Array.isArray(parsed?.[key])) entries = (parsed[key] as T[]).filter((entry) => entry && typeof entry === 'object');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      return work(entries, (next) => writeFileAtomic(filePath, JSON.stringify({ version: 1, [key]: next }, null, 2)));
    };
    const result = queue.then(run, run);
    queue = result.catch(() => {});
    return result;
  };
}

const publicClient = (client: StoredClient): PublicClient => ({
  id: client.id,
  label: client.label,
  createdAt: client.createdAt,
  lastUsedAt: client.lastUsedAt ?? null,
  revokedAt: client.revokedAt ?? null,
  expiresAt: client.expiresAt ?? null,
  clientKind: client.clientKind ?? null,
  authMethod: client.authMethod ?? null,
  pairingId: client.pairingId ?? null,
  deviceName: client.deviceName ?? null,
  devicePlatform: client.devicePlatform ?? null,
  deviceModel: client.deviceModel ?? null,
  appVersion: client.appVersion ?? null,
  usesRelay: client.usesRelay === true,
  lastTransport: client.lastTransport ?? null,
});

export function createRemoteClientStore(filePath: string) {
  const withClients = createListStore<StoredClient>(filePath, 'clients');
  const revocationListeners = new Set<(id: string) => void>();
  const notifyRevoked = (id: string) => {
    for (const listener of revocationListeners) {
      try {
        listener(id);
      } catch {
        // Revocation stays durable even if a consumer already stopped.
      }
    }
  };

  const createClient = (input: CreateClientInput = {}) =>
    withClients(async (clients, save) => {
      const token = `${TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
      const usesRelay = input.usesRelay === true;
      const client: StoredClient = {
        id: crypto.randomBytes(12).toString('hex'),
        label: (optionalString(input.label) ?? 'Remote client').slice(0, MAX_LABEL_LENGTH),
        tokenHash: hash(token),
        createdAt: new Date().toISOString(),
        lastUsedAt: null,
        revokedAt: null,
        expiresAt: timestamp(input.expiresAt),
        clientKind: optionalString(input.clientKind),
        dedupeKey: optionalString(input.dedupeKey),
        authMethod: optionalString(input.authMethod),
        pairingId: optionalString(input.pairingId),
        deviceName: optionalString(input.deviceName),
        devicePlatform: optionalString(input.devicePlatform),
        deviceModel: optionalString(input.deviceModel),
        appVersion: optionalString(input.appVersion),
        usesRelay,
        relayUrl: usesRelay ? optionalString(input.relayUrl) : null,
        lastTransport: null,
      };
      let next = clients;
      if (client.dedupeKey) {
        // Dedupe identity is dedupeKey + usesRelay + relayUrl.
        const sameConnection = (entry: StoredClient) =>
          entry.usesRelay === client.usesRelay && (entry.relayUrl ?? null) === client.relayUrl;
        const renamed = clients
          .filter((e) => sameConnection(e) && e.dedupeKey === client.dedupeKey && e.labelRenamed === true)
          .at(-1);
        next = clients.filter((e) => !(sameConnection(e) && e.dedupeKey === client.dedupeKey));
        if (client.clientKind) {
          next = next.filter((e) => !(sameConnection(e) && e.label === client.label && !e.clientKind && !e.dedupeKey));
        }
        if (renamed) {
          client.label = renamed.label;
          client.labelRenamed = true;
        }
      }
      next = [...next, client];
      await save(next);
      for (const old of clients) if (!next.includes(old)) notifyRevoked(old.id);
      return { client: publicClient(client), token };
    });

  const authenticateBearerToken = (token: string, transport: 'relay' | 'direct' = 'direct') => {
    if (!token.startsWith(TOKEN_PREFIX) && !token.startsWith(LEGACY_TOKEN_PREFIX)) return Promise.resolve(null);
    return withClients(async (clients, save) => {
      const tokenHash = hash(token);
      const client = clients.find((e) => !e.revokedAt && equalHex(String(e.tokenHash), tokenHash));
      if (!client || !isClientActive(publicClient(client))) return null;
      const lastUsed = Date.parse(client.lastUsedAt ?? '');
      if (!Number.isFinite(lastUsed) || Date.now() - lastUsed >= LAST_USED_WRITE_INTERVAL_MS || client.lastTransport !== transport) {
        client.lastUsedAt = new Date().toISOString();
        client.lastTransport = transport;
        await save(clients);
      }
      return publicClient(client);
    });
  };

  const list = () => withClients((clients) => clients.map(publicClient));

  return {
    createClient,
    authenticateBearerToken,
    list,
    get: async (id: string) => (await list()).find((client) => client.id === id) ?? null,
    hasActiveRelayClients: async () => (await list()).some((c) => c.usesRelay && isClientActive(c)),
    rename: (id: string, label: unknown) => {
      const text = optionalString(label);
      if (!text || text.length > MAX_LABEL_LENGTH) return Promise.reject(httpError(400, 'Client label must contain 1–80 characters'));
      return withClients(async (clients, save) => {
        const client = clients.find((e) => e.id === id);
        if (!client) return null;
        client.label = text;
        client.labelRenamed = true;
        await save(clients);
        return publicClient(client);
      });
    },
    revoke: (id: string) =>
      withClients(async (clients, save) => {
        const client = clients.find((e) => e.id === id);
        if (!client) return { revoked: false as const };
        client.revokedAt ??= new Date().toISOString();
        await save(clients);
        notifyRevoked(id);
        return { revoked: true as const, client: publicClient(client) };
      }),
    purgeRevoked: () =>
      withClients(async (clients, save) => {
        const next = clients.filter((e) => !e.revokedAt);
        if (next.length !== clients.length) await save(next);
        return { purged: clients.length - next.length };
      }),
    subscribeRevocation(listener: (id: string) => void) {
      revocationListeners.add(listener);
      return () => void revocationListeners.delete(listener);
    },
  };
}

export type RemoteClientStore = ReturnType<typeof createRemoteClientStore>;
