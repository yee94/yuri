/**
 * Host-side client for the APNs Push Relay (`/v1/push/*`, see packages/relay-native push.rs).
 * Every request is signed with the relay signing key; sign strings must match the relay byte for byte.
 */
import type { PushRelaySigner } from '../relay/identity.ts';

export type ApnsEnv = 'production' | 'sandbox';

export interface LiveActivityItemPayload {
  readonly sessionID: string;
  readonly title: string;
  readonly status: string;
  /** Unix seconds (integer). */
  readonly startedAt: number;
  readonly endedAt?: number;
}

export interface LiveActivityContentState {
  readonly status: string;
  readonly eventVersion: number;
  /** Unix seconds (integer). */
  readonly updatedAt: number;
  readonly endedAt?: number;
  readonly title?: string;
  readonly workingCount?: number;
  readonly items?: readonly LiveActivityItemPayload[];
}

export interface PushRelaySendResult {
  readonly token: string;
  readonly ok: boolean;
  /** The relay dropped the token (APNs said it is gone); stop using it. */
  readonly drop?: boolean;
}

export interface PushRelayClient {
  readonly registerToken: (token: string, bundleId?: string) => Promise<boolean>;
  readonly registerLiveActivityToken: (token: string, bundleId?: string) => Promise<boolean>;
  readonly unregisterLiveActivityToken: (token: string) => Promise<boolean>;
  readonly send: (input: {
    tokens: readonly string[];
    title: string;
    body?: string;
    collapseId?: string;
    data?: Readonly<Record<string, string>>;
  }) => Promise<PushRelaySendResult[] | null>;
  readonly liveActivity: (input: {
    tokens: readonly string[];
    event: 'update' | 'end';
    contentState: LiveActivityContentState;
    /** Unix seconds; `end` only. */
    dismissalDate?: number;
    /** Unix seconds; `update` only. */
    staleDate?: number;
  }) => Promise<PushRelaySendResult[] | null>;
}

const IOS_TOKEN = /^[0-9a-fA-F]{64}$/;
export const isRelayApnsToken = (token: string): boolean => IOS_TOKEN.test(token);

/** `https://host[/base]`, or `http://` on loopback only. Credentials, query and fragment are rejected. */
export function canonicalizePushRelayUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.username || url.password || url.search || url.hash) return null;
    const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return null;
    return url.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export const parseApnsEnv = (value: unknown): ApnsEnv => (value === 'sandbox' ? 'sandbox' : 'production');

/** Derives the HTTP(S) push origin from a paired `ws(s)://` Private Relay URL. */
export function pushRelayUrlFromRelayUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if ((url.protocol !== 'ws:' && url.protocol !== 'wss:') || url.username || url.password) return null;
    const protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
    return canonicalizePushRelayUrl(`${protocol}//${url.host}`);
  } catch {
    return null;
  }
}

const sortedTokens = (tokens: readonly string[]) => [...tokens].sort().join(',');

/** Mirrors `register_sign_message` / `unregister_live_activity_sign_message`. */
export const registerSignMessage = (ts: number, token: string, kind?: string, bundleId?: string): string =>
  `${ts}.${token}.ios${kind ? `.${kind}` : ''}${bundleId ? `.${bundleId}` : ''}`;

/** Mirrors `send_sign_message`. */
export const sendSignMessage = (ts: number, tokens: readonly string[], title: string): string =>
  `${ts}.${sortedTokens(tokens)}.${title}`;

/** Mirrors `live_activity_sign_message`, including serde's `LiveActivityItem` key order. */
export const liveActivitySignMessage = (
  ts: number,
  tokens: readonly string[],
  event: 'update' | 'end',
  state: LiveActivityContentState,
  dismissalDate?: number,
  staleDate?: number,
): string => {
  let message = `${ts}.${sortedTokens(tokens)}.${event}.${state.status}.${state.eventVersion}.${state.updatedAt}.${state.endedAt ?? ''}.${dismissalDate ?? ''}.${staleDate ?? ''}`;
  if (state.title !== undefined || state.workingCount !== undefined || state.items !== undefined) {
    const items = (state.items ?? []).map((item) => ({
      sessionID: item.sessionID,
      title: item.title,
      status: item.status,
      startedAt: item.startedAt,
      ...(item.endedAt !== undefined ? { endedAt: item.endedAt } : {}),
    }));
    message += `.${state.title ?? ''}.${state.workingCount ?? ''}.${JSON.stringify(items)}`;
  }
  return message;
};

const REQUEST_TIMEOUT_MS = 10_000;

export function createPushRelayClient(deps: {
  readonly baseUrl: string;
  readonly env: ApnsEnv;
  readonly signer: () => Promise<PushRelaySigner>;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}): PushRelayClient {
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  let lastTs = 0;
  // Replay keys include `ts`; two requests signed in the same millisecond must still differ.
  const nextTs = () => (lastTs = Math.max(now(), lastTs + 1));

  const post = async (path: string, body: Record<string, unknown>): Promise<Response | null> => {
    try {
      return await doFetch(`${deps.baseUrl}${path}`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      return null;
    }
  };

  const failure = (path: string, response: Response | null) => {
    // Status only: request bodies carry device tokens.
    console.warn(`[push-relay] ${path} failed${response ? ` (${response.status})` : ''}`);
  };

  const register = async (path: string, token: string, kind: string | undefined, bundleId: string | undefined) => {
    if (!isRelayApnsToken(token)) return false;
    const signer = await deps.signer();
    const ts = nextTs();
    const response = await post(path, {
      token,
      platform: 'ios',
      ...(kind ? { kind } : {}),
      ...(bundleId ? { bundleId } : {}),
      publicKeyJwk: signer.publicKeyJwk,
      ts,
      sig: signer.sign(registerSignMessage(ts, token, kind, bundleId)),
    });
    if (response?.ok && (await response.json().catch(() => null))?.ok === true) return true;
    failure(path, response);
    return false;
  };

  const results = async (path: string, response: Response | null): Promise<PushRelaySendResult[] | null> => {
    if (!response?.ok) {
      failure(path, response);
      return null;
    }
    const body = (await response.json().catch(() => null)) as { results?: unknown } | null;
    return Array.isArray(body?.results) ? (body.results as PushRelaySendResult[]) : null;
  };

  return {
    registerToken: (token, bundleId) => register('/v1/push/register-token', token, undefined, bundleId),
    registerLiveActivityToken: (token, bundleId) =>
      register('/v1/push/register-live-activity-token', token, 'liveactivity', bundleId),
    async unregisterLiveActivityToken(token) {
      if (!isRelayApnsToken(token)) return false;
      const signer = await deps.signer();
      const ts = nextTs();
      const response = await post('/v1/push/unregister-live-activity-token', {
        token,
        platform: 'ios',
        kind: 'liveactivity',
        publicKeyJwk: signer.publicKeyJwk,
        ts,
        sig: signer.sign(registerSignMessage(ts, token, 'liveactivity')),
      });
      if (response?.ok && (await response.json().catch(() => null))?.ok === true) return true;
      failure('/v1/push/unregister-live-activity-token', response);
      return false;
    },
    async send({ tokens, title, body, collapseId, data }) {
      const valid = tokens.filter(isRelayApnsToken);
      if (!valid.length) return [];
      const signer = await deps.signer();
      const ts = nextTs();
      const response = await post('/v1/push/send', {
        tokens: valid,
        title,
        ...(body ? { body } : {}),
        ...(collapseId ? { collapseId } : {}),
        ...(data && Object.keys(data).length ? { data } : {}),
        env: deps.env,
        publicKeyJwk: signer.publicKeyJwk,
        ts,
        sig: signer.sign(sendSignMessage(ts, valid, title)),
      });
      return results('/v1/push/send', response);
    },
    async liveActivity({ tokens, event, contentState, dismissalDate, staleDate }) {
      const valid = tokens.filter(isRelayApnsToken);
      if (!valid.length) return [];
      const signer = await deps.signer();
      const ts = nextTs();
      const dismissal = event === 'end' ? dismissalDate : undefined;
      const stale = event === 'update' ? staleDate : undefined;
      const response = await post('/v1/push/live-activity', {
        tokens: valid,
        event,
        contentState,
        ...(dismissal !== undefined ? { dismissalDate: dismissal } : {}),
        ...(stale !== undefined ? { staleDate: stale } : {}),
        env: deps.env,
        publicKeyJwk: signer.publicKeyJwk,
        ts,
        sig: signer.sign(liveActivitySignMessage(ts, valid, event, contentState, dismissal, stale)),
      });
      return results('/v1/push/live-activity', response);
    },
  };
}
