// APNs (Apple Push Notification service) runtime for the native iOS mobile app.
//
// Device tokens are persisted per UI session (mirrors push-runtime.js). Delivery has two
// modes, chosen at send time:
//   - Relay (default): POST tokens + generic text to a configured Push service
//     (`YURI_PUSH_RELAY_URL`, or `/v1/push/*` on a custom Relay host). The product
//     default Workers Relay has no Push service. The isolated Push process holds
//     the project APNs key and signs+sends.
//   - Direct (fallback): sign an ES256 JWT with Node crypto and send over HTTP/2 ourselves,
//     for self-hosters who set YURI_APNS_* and YURI_PUSH_RELAY_DISABLED=true.
// Wired into the same trigger fanout as web push (see runtime.js); the relay carries only
// generic, model-based text (no session content) — see APNS.md.

import {
  getOrCreateRelaySigningKeypair,
  signRelayMessage as signRelayMessageShared,
} from '../relay/signing-key.js';
import { DEFAULT_RELAY_URL, derivePushSendUrlFromRelayUrl } from '../relay/service.js';
import {
  APNS_DEFAULT_LOCALE,
  localizeApnsPayload,
  normalizeApnsLocale,
} from './apns-titles.js';

const APNS_TOKENS_VERSION = 2;
const APNS_TOKENS_SUPPORTED_VERSIONS = new Set([1, APNS_TOKENS_VERSION]);
const APNS_HOST_PRODUCTION = 'https://api.push.apple.com';
const APNS_HOST_SANDBOX = 'https://api.sandbox.push.apple.com';
// APNs rejects auth tokens older than 1h; refresh well inside that window.
const JWT_TTL_MS = 50 * 60 * 1000;
const DEFAULT_BUNDLE_ID = 'com.yee94.yuri';
const parseBundleId = (value) => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > 255 || !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(value)) throw new Error('Invalid push bundleId');
  return value;
};
const MAX_TOKENS_PER_SESSION = 10;
const MAX_LIVE_ACTIVITY_TOKENS_PER_SESSION = 8;
const MAX_LIVE_ACTIVITY_TOKEN_CHARS = 512;
const MAX_LIVE_ACTIVITY_ID_CHARS = 128;
const LIVE_ACTIVITY_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const LIVE_ACTIVITY_COMPLETE_DISMISSAL_SECONDS = 15 * 60;
const LIVE_ACTIVITY_ERROR_DISMISSAL_SECONDS = 60 * 60;
const LIVE_ACTIVITY_STALE_SECONDS = 20 * 60;
const LIVE_ACTIVITY_AGGREGATE_SESSION_ID = 'live';
const MAX_LIVE_ACTIVITY_SNAPSHOT_ITEMS = 4;
const LIVE_ACTIVITY_ITEM_STATUSES = new Set([
  'working', 'tool', 'retry', 'input', 'permission', 'stale', 'complete', 'error',
]);

const parseLiveActivitySnapshot = (value) => {
  if (!Array.isArray(value)) return undefined;
  const items = [];
  for (const raw of value.slice(0, MAX_LIVE_ACTIVITY_SNAPSHOT_ITEMS)) {
    if (!raw || typeof raw !== 'object') continue;
    const sessionId = typeof raw.sessionId === 'string'
      ? raw.sessionId.trim()
      : (typeof raw.sessionID === 'string' ? raw.sessionID.trim() : '');
    if (!sessionId || sessionId.length > MAX_LIVE_ACTIVITY_ID_CHARS) continue;
    const status = typeof raw.status === 'string' && LIVE_ACTIVITY_ITEM_STATUSES.has(raw.status)
      ? raw.status
      : 'working';
    const startedAt = Number(raw.startedAt);
    if (!Number.isFinite(startedAt)) continue;
    const item = {
      sessionId,
      title: typeof raw.title === 'string' ? raw.title.slice(0, 80) : '',
      status,
      startedAt,
    };
    const endedAt = Number(raw.endedAt);
    if (Number.isFinite(endedAt)) item.endedAt = endedAt;
    items.push(item);
  }
  return items;
};

const liveActivityItemIsWorking = (status) => status !== 'complete' && status !== 'error';

const liveActivityEntryCoversSession = (entry, sessionId) => {
  if (entry.sessionId === sessionId) return true;
  if (Array.isArray(entry.snapshot) && entry.snapshot.length > 0) {
    return entry.snapshot.some((item) => item.sessionId === sessionId);
  }
  return entry.sessionId === LIVE_ACTIVITY_AGGREGATE_SESSION_ID;
};

const contentStateFromSnapshot = (snapshot, status, eventVersion, updatedAt, endedAt) => {
  const working = snapshot.filter((item) => liveActivityItemIsWorking(item.status));
  const primary = working[0] ?? snapshot[0];
  const contentState = {
    status,
    eventVersion,
    updatedAt,
    workingCount: working.length,
    items: snapshot.map((item) => {
      const next = {
        sessionID: item.sessionId,
        title: item.title,
        status: item.status,
        startedAt: item.startedAt,
      };
      if (item.endedAt !== undefined) next.endedAt = item.endedAt;
      return next;
    }),
  };
  if (primary?.title) contentState.title = primary.title;
  if (endedAt !== undefined) contentState.endedAt = endedAt;
  return contentState;
};
const MAX_RELAY_SEND_TOKENS = 100;
const RELAY_REGISTER_CONCURRENCY = 16;
const APNS_COLLAPSE_ID_MAX_BYTES = 64;
const LIVE_ACTIVITY_KIND = 'liveactivity';
const LIVE_ACTIVITY_PLATFORM = 'ios';
const LIVE_ACTIVITY_TERMINAL_STATUSES = new Set(['complete', 'error']);
// APNs reasons that mean the token is permanently invalid → drop it.
const DEAD_TOKEN_REASONS = new Set(['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic']);

const mapWithBoundedConcurrency = async (items, concurrency, mapper) => {
  const results = new Array(items.length);
  const limit = Math.max(1, concurrency);
  for (let start = 0; start < items.length; start += limit) {
    const end = Math.min(start + limit, items.length);
    await Promise.all(
      items.slice(start, end).map(async (item, offset) => {
        results[start + offset] = await mapper(item, start + offset);
      }),
    );
  }
  return results;
};

const apnsCollapseId = (tag) => {
  if (typeof tag !== 'string' || tag.length === 0) return undefined;
  if (Buffer.byteLength(tag, 'utf8') > APNS_COLLAPSE_ID_MAX_BYTES) return undefined;
  return tag;
};

const trimmedEnv = (name) => {
  const value = process.env[name];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
};

// Env vars commonly store the .p8 with literal "\n" sequences; restore real newlines.
const normalizePem = (value) => (typeof value === 'string' ? value.replace(/\\n/g, '\n').trim() : '');

export const createApnsRuntime = (deps) => {
  const {
    fsPromises,
    path,
    crypto,
    http2,
    APNS_TOKENS_FILE_PATH,
    readSettingsFromDiskMigrated,
    writeSettingsToDisk,
    // Strict settings reader gating identity regeneration (see signing-key.js).
    readSettingsStrict,
    resolveEffectiveRelayUrl,
  } = deps;

  let persistLock = Promise.resolve();
  let cachedJwt = null; // { token, issuedAtMs, keyId }
  let cachedRelayKey = null; // { privateKey, publicJwk }
  let warnedUnconfigured = false;
  let registrationSuccessCache = new Map();
  let registrationCacheRegisterUrl = null;
  let liveActivityRegistrationSuccessCache = new Map();
  let liveActivityRegistrationCacheRegisterUrl = null;

  // ---------------------------------------------------------------------------
  // Per-server relay signing identity (ECDSA P-256). Auto-generated + persisted in settings
  // (mirrors getOrCreateVapidKeys). The relay derives serverId = SHA-256(publicKey), verifies
  // each request's signature, and only delivers to tokens this server registered — so a leaked
  // device token alone can't be used to push. Zero-config: the keypair generates on first use.
  // ---------------------------------------------------------------------------

  // Key access lives in lib/relay/signing-key.js now (shared with the private
  // relay identity — same keypair, same storage, same serverId derivation).
  const getOrCreateRelayKeypair = async () => {
    if (cachedRelayKey) return cachedRelayKey;
    cachedRelayKey = await getOrCreateRelaySigningKeypair({ crypto, readSettingsFromDiskMigrated, writeSettingsToDisk, readSettingsStrict });
    return cachedRelayKey;
  };

  const signRelayMessage = (privateKey, message) => signRelayMessageShared({ crypto }, privateKey, message);

  // Trim to the 4 fields the relay's schema accepts (and that feed the serverId hash).
  const relayPublicJwk = (publicJwk) => ({
    kty: publicJwk.kty,
    crv: publicJwk.crv,
    x: publicJwk.x,
    y: publicJwk.y,
  });

  const registrationCacheKey = (registerUrl, token, platform, bundleId) =>
    `${registerUrl}\0${token}\0${platform}\0${bundleId ?? ''}`;

  const rememberRelayRegisterUrl = (registerUrl) => {
    if (registrationCacheRegisterUrl === registerUrl) return;
    registrationSuccessCache = new Map();
    registrationCacheRegisterUrl = registerUrl;
  };

  const rememberLiveActivityRelayRegisterUrl = (registerUrl) => {
    if (liveActivityRegistrationCacheRegisterUrl === registerUrl) return;
    liveActivityRegistrationSuccessCache = new Map();
    liveActivityRegistrationCacheRegisterUrl = registerUrl;
  };

  const liveActivityRegistrationCacheKey = (registerUrl, token) =>
    `${registerUrl}\0${token}\0${LIVE_ACTIVITY_PLATFORM}\0${LIVE_ACTIVITY_KIND}`;

  const isLimitedId = (value, maxChars) =>
    typeof value === 'string' && value.length > 0 && value.length <= maxChars;

  const boundRegistrationCache = (registerUrl, entries) => {
    rememberRelayRegisterUrl(registerUrl);
    const allowed = new Set(
      entries.map((entry) => registrationCacheKey(registerUrl, entry.deviceToken, entry.platform, entry.bundleId)),
    );
    for (const key of registrationSuccessCache.keys()) {
      if (!allowed.has(key)) registrationSuccessCache.delete(key);
    }
  };

  const registerTokenWithRelay = async (token, platform = 'ios', relayOverride, bundleId) => {
    const relay = relayOverride ?? (await resolveRelayConfig());
    if (!relay) return true; // direct mode — no relay binding needed
    rememberRelayRegisterUrl(relay.registerUrl);
    const cacheKey = registrationCacheKey(relay.registerUrl, token, platform, bundleId);
    if (registrationSuccessCache.has(cacheKey)) return true;
    try {
      const { privateKey, publicJwk } = await getOrCreateRelayKeypair();
      const ts = Date.now();
      // platform is part of the signed message so it can't be tampered en route.
      const sig = signRelayMessage(privateKey, `${ts}.${token}.${platform}${bundleId ? `.${bundleId}` : ''}`);
      const res = await fetch(relay.registerUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token, platform, bundleId, publicKeyJwk: relayPublicJwk(publicJwk), ts, sig }),
      });
      if (!res.ok) {
        console.warn(`[Push relay] register-token failed status=${res.status}`);
        return false;
      }
      registrationSuccessCache.set(cacheKey, true);
      return true;
    } catch (error) {
      console.warn('[Push relay] register-token request failed:', error?.message ?? error);
      return false;
    }
  };

  const registerLiveActivityTokenWithRelay = async (token, relayOverride, bundleId) => {
    const relay = relayOverride ?? (await resolveRelayConfig());
    if (!relay) return true;
    rememberLiveActivityRelayRegisterUrl(relay.liveActivityRegisterUrl);
    const cacheKey = liveActivityRegistrationCacheKey(relay.liveActivityRegisterUrl, token);
    if (liveActivityRegistrationSuccessCache.get(cacheKey) === (bundleId ?? '')) return true;
    try {
      const { privateKey, publicJwk } = await getOrCreateRelayKeypair();
      const ts = Date.now();
      const sig = signRelayMessage(
        privateKey,
        `${ts}.${token}.${LIVE_ACTIVITY_PLATFORM}.${LIVE_ACTIVITY_KIND}${bundleId ? `.${bundleId}` : ''}`,
      );
      const res = await fetch(relay.liveActivityRegisterUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token,
          platform: LIVE_ACTIVITY_PLATFORM,
          kind: LIVE_ACTIVITY_KIND,
          bundleId,
          publicKeyJwk: relayPublicJwk(publicJwk),
          ts,
          sig,
        }),
      });
      if (!res.ok) {
        console.warn(`[Push relay] register-live-activity-token failed status=${res.status}`);
        return false;
      }
      liveActivityRegistrationSuccessCache.set(cacheKey, bundleId ?? '');
      return true;
    } catch (error) {
      console.warn('[Push relay] register-live-activity-token request failed:', error?.message ?? error);
      return false;
    }
  };

  const unregisterLiveActivityTokenWithRelay = async (token) => {
    const relay = await resolveRelayConfig();
    if (!relay || !isLimitedId(token, MAX_LIVE_ACTIVITY_TOKEN_CHARS)) return;
    rememberLiveActivityRelayRegisterUrl(relay.liveActivityRegisterUrl);
    liveActivityRegistrationSuccessCache.delete(
      liveActivityRegistrationCacheKey(relay.liveActivityRegisterUrl, token),
    );
    try {
      const { privateKey, publicJwk } = await getOrCreateRelayKeypair();
      const ts = Date.now();
      const sig = signRelayMessage(
        privateKey,
        `${ts}.${token}.${LIVE_ACTIVITY_PLATFORM}.${LIVE_ACTIVITY_KIND}`,
      );
      const res = await fetch(relay.liveActivityUnregisterUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token,
          platform: LIVE_ACTIVITY_PLATFORM,
          kind: LIVE_ACTIVITY_KIND,
          publicKeyJwk: relayPublicJwk(publicJwk),
          ts,
          sig,
        }),
      });
      if (!res.ok) {
        console.warn(`[Push relay] unregister-live-activity-token failed status=${res.status}`);
      }
    } catch (error) {
      console.warn('[Push relay] unregister-live-activity-token request failed:', error?.message ?? error);
    }
  };

  // ---------------------------------------------------------------------------
  // Token persistence (same shape + write-lock pattern as push-runtime.js)
  // ---------------------------------------------------------------------------

  const emptyStore = () => ({
    version: APNS_TOKENS_VERSION,
    tokensBySession: {},
    liveActivityTokensBySession: {},
    liveActivityEventVersions: {},
  });

  const readTokensFromDisk = async () => {
    try {
      const raw = await fsPromises.readFile(APNS_TOKENS_FILE_PATH, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !APNS_TOKENS_SUPPORTED_VERSIONS.has(parsed.version)) {
        return emptyStore();
      }
      const tokensBySession =
        parsed.tokensBySession && typeof parsed.tokensBySession === 'object' ? parsed.tokensBySession : {};
      const liveActivityTokensBySession =
        parsed.liveActivityTokensBySession && typeof parsed.liveActivityTokensBySession === 'object'
          ? parsed.liveActivityTokensBySession
          : {};
      const liveActivityEventVersions =
        parsed.liveActivityEventVersions && typeof parsed.liveActivityEventVersions === 'object'
          ? parsed.liveActivityEventVersions
          : {};
      return {
        version: APNS_TOKENS_VERSION,
        tokensBySession,
        liveActivityTokensBySession,
        liveActivityEventVersions,
      };
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ENOENT') {
        return emptyStore();
      }
      console.warn('Failed to read APNs tokens file:', error);
      return emptyStore();
    }
  };

  const writeTokensToDisk = async (data) => {
    await fsPromises.mkdir(path.dirname(APNS_TOKENS_FILE_PATH), { recursive: true });
    await fsPromises.writeFile(APNS_TOKENS_FILE_PATH, JSON.stringify(data, null, 2), 'utf8');
  };

  const persistTokenUpdate = async (mutate) => {
    persistLock = persistLock.then(async () => {
      const current = await readTokensFromDisk();
      const base = {
        version: APNS_TOKENS_VERSION,
        tokensBySession: current.tokensBySession || {},
        liveActivityTokensBySession: current.liveActivityTokensBySession || {},
        liveActivityEventVersions: current.liveActivityEventVersions || {},
      };
      const next = mutate(base);
      const written = {
        version: APNS_TOKENS_VERSION,
        tokensBySession: next.tokensBySession || {},
        liveActivityTokensBySession: next.liveActivityTokensBySession ?? base.liveActivityTokensBySession,
        liveActivityEventVersions: next.liveActivityEventVersions ?? base.liveActivityEventVersions,
      };
      await writeTokensToDisk(written);
      return written;
    });
    return persistLock;
  };

  const normalizeTokens = (record) => {
    if (!Array.isArray(record)) return [];
    return record
      .map((entry) => {
        if (!entry || typeof entry !== 'object') return null;
        const deviceToken = entry.deviceToken;
        if (typeof deviceToken !== 'string' || deviceToken.trim().length === 0) return null;
        try { parseBundleId(entry.bundleId); } catch { return null; }
        return {
          deviceToken: deviceToken.trim(),
          createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : null,
          lastSeenAt: typeof entry.lastSeenAt === 'number' ? entry.lastSeenAt : null,
          userAgent: typeof entry.userAgent === 'string' ? entry.userAgent : undefined,
          // 'ios' (APNs) or 'android' (FCM). Older entries without one are APNs by default.
          platform: entry.platform === 'android' ? 'android' : 'ios',
          // App UI locale at last registration; missing → English titles (legacy tokens).
          locale: normalizeApnsLocale(entry.locale),
          bundleId: entry.bundleId,
          ...(typeof entry.routeBinding === 'string' && /^[a-f0-9]{64}$/.test(entry.routeBinding) ? { routeBinding: entry.routeBinding } : {}),
        };
      })
      .filter(Boolean);
  };

  const normalizeLiveActivityTokens = (record, now = Date.now()) => {
    if (!Array.isArray(record)) return [];
    return record
      .map((entry) => {
        if (!entry || typeof entry !== 'object') return null;
        const token = typeof entry.token === 'string' ? entry.token.trim() : '';
        const activityId = typeof entry.activityId === 'string' ? entry.activityId.trim() : '';
        const sessionId = typeof entry.sessionId === 'string' ? entry.sessionId.trim() : '';
        if (!isLimitedId(token, MAX_LIVE_ACTIVITY_TOKEN_CHARS)) return null;
        if (!isLimitedId(activityId, MAX_LIVE_ACTIVITY_ID_CHARS)) return null;
        if (!isLimitedId(sessionId, MAX_LIVE_ACTIVITY_ID_CHARS)) return null;
        try { parseBundleId(entry.bundleId); } catch { return null; }
        const createdAt = typeof entry.createdAt === 'number' ? entry.createdAt : null;
        const lastSeenAt = typeof entry.lastSeenAt === 'number' ? entry.lastSeenAt : createdAt;
        if (typeof lastSeenAt === 'number' && now - lastSeenAt > LIVE_ACTIVITY_TOKEN_TTL_MS) return null;
        const snapshot = parseLiveActivitySnapshot(entry.snapshot);
        return { token, activityId, sessionId, snapshot, createdAt, lastSeenAt, bundleId: entry.bundleId };
      })
      .filter(Boolean);
  };

  const pruneLiveActivityTokensBySession = (liveActivityTokensBySession, now = Date.now()) => {
    const next = {};
    for (const [uiSessionToken, record] of Object.entries(liveActivityTokensBySession || {})) {
      const entries = normalizeLiveActivityTokens(record, now);
      if (entries.length > 0) next[uiSessionToken] = entries;
    }
    return next;
  };

  const countLiveActivityTokenCopies = (liveActivityTokensBySession, token) => {
    let count = 0;
    for (const record of Object.values(liveActivityTokensBySession || {})) {
      for (const entry of record) {
        if (entry?.token === token) count += 1;
      }
    }
    return count;
  };

  // Normalize an incoming platform hint to the two we support; default to APNs/iOS since that
  // was the only registrant before Android/FCM existed.
  const normalizePlatform = (platform) => (platform === 'android' ? 'android' : 'ios');

  const listUniqueTokenEntries = (store) => {
    const unique = [];
    const seen = new Map();
    for (const record of Object.values(store.tokensBySession || {})) {
      for (const entry of normalizeTokens(record)) {
        const key = `${entry.deviceToken}\0${entry.platform}`;
        const priorIndex = seen.get(key);
        if (priorIndex == null) {
          seen.set(key, unique.length);
          unique.push(entry);
          continue;
        }
        // Same device may register under multiple UI sessions; keep the freshest locale.
        const prior = unique[priorIndex];
        const priorSeen = typeof prior.lastSeenAt === 'number' ? prior.lastSeenAt : 0;
        const nextSeen = typeof entry.lastSeenAt === 'number' ? entry.lastSeenAt : 0;
        if (nextSeen >= priorSeen) unique[priorIndex] = entry;
      }
    }
    return unique;
  };

  const addOrUpdateApnsToken = async (uiSessionToken, deviceToken, userAgent, platform, locale, bundleId, routeBinding) => {
    parseBundleId(bundleId);
    if (!uiSessionToken || typeof deviceToken !== 'string' || deviceToken.trim().length === 0) return;
    const token = deviceToken.trim();
    const tokenPlatform = normalizePlatform(platform);
    const tokenLocale = normalizeApnsLocale(locale);
    let tokenBundleId = bundleId;
    const now = Date.now();

    await persistTokenUpdate((current) => {
      const tokensBySession = { ...(current.tokensBySession || {}) };
      const existing = normalizeTokens(tokensBySession[uiSessionToken]);
      const prior = existing.find((entry) => entry.deviceToken === token);
      tokenBundleId ??= prior?.bundleId;
      const filtered = existing.filter((entry) => entry.deviceToken !== token);
      filtered.unshift({
        deviceToken: token,
        createdAt: typeof prior?.createdAt === 'number' ? prior.createdAt : now,
        lastSeenAt: now,
        userAgent: typeof userAgent === 'string' && userAgent.length > 0 ? userAgent : undefined,
        platform: tokenPlatform,
        locale: tokenLocale,
        bundleId: tokenBundleId,
        ...(routeBinding ? { routeBinding } : {}),
      });
      tokensBySession[uiSessionToken] = filtered.slice(0, MAX_TOKENS_PER_SESSION);
      return { version: APNS_TOKENS_VERSION, tokensBySession };
    });

    // (Re)bind this token to our server on the relay so only we can push to it. The device
    // re-sends its token on each launch; this is an idempotent upsert relay-side, and binding
    // every time (not just for new tokens) keeps existing tokens bound after a relay/server
    // upgrade rather than silently going unbound. Platform is bound too so the relay routes
    // it to APNs vs FCM.
    const relay = await resolveRelayConfig();
    if (relay) return registerTokenWithRelay(token, tokenPlatform, relay, tokenBundleId);
    if (!routeBinding) return;
    const config = await resolveApnsConfig();
    return Boolean(config && config.bundleId === tokenBundleId);
  };

  const removeApnsToken = async (uiSessionToken, deviceToken) => {
    if (!uiSessionToken || !deviceToken) return;
    await persistTokenUpdate((current) => {
      const tokensBySession = { ...(current.tokensBySession || {}) };
      const filtered = normalizeTokens(tokensBySession[uiSessionToken]).filter(
        (entry) => entry.deviceToken !== deviceToken,
      );
      if (filtered.length === 0) delete tokensBySession[uiSessionToken];
      else tokensBySession[uiSessionToken] = filtered;
      return { version: APNS_TOKENS_VERSION, tokensBySession };
    });
  };

  const removeApnsTokenFromAllSessions = async (deviceToken) => {
    if (!deviceToken) return;
    await persistTokenUpdate((current) => {
      const tokensBySession = { ...(current.tokensBySession || {}) };
      for (const [session, entries] of Object.entries(tokensBySession)) {
        const filtered = normalizeTokens(entries).filter((entry) => entry.deviceToken !== deviceToken);
        if (filtered.length === 0) delete tokensBySession[session];
        else tokensBySession[session] = filtered;
      }
      return { version: APNS_TOKENS_VERSION, tokensBySession };
    });
  };

  const addOrUpdateLiveActivityToken = async (uiSessionToken, token, activityId, sessionId, snapshot, bundleId) => {
    parseBundleId(bundleId);
    let tokenBundleId = bundleId;
    if (!uiSessionToken) return;
    const trimmedToken = typeof token === 'string' ? token.trim() : '';
    const trimmedActivityId = typeof activityId === 'string' ? activityId.trim() : '';
    const trimmedSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!isLimitedId(trimmedToken, MAX_LIVE_ACTIVITY_TOKEN_CHARS)) return;
    if (!isLimitedId(trimmedActivityId, MAX_LIVE_ACTIVITY_ID_CHARS)) return;
    if (!isLimitedId(trimmedSessionId, MAX_LIVE_ACTIVITY_ID_CHARS)) return;
    const now = Date.now();
    let replacedToken = null;

    await persistTokenUpdate((current) => {
      const liveActivityTokensBySession = pruneLiveActivityTokensBySession(
        current.liveActivityTokensBySession,
        now,
      );
      const existing = liveActivityTokensBySession[uiSessionToken] || [];
      const replaced = existing.find((entry) => entry.activityId === trimmedActivityId);
      tokenBundleId ??= replaced?.bundleId;
      if (replaced && replaced.token !== trimmedToken) replacedToken = replaced.token;
      const filtered = existing.filter(
        (entry) => entry.activityId !== trimmedActivityId && entry.token !== trimmedToken,
      );
      const nextSnapshot = parseLiveActivitySnapshot(snapshot) ?? replaced?.snapshot;
      filtered.unshift({
        token: trimmedToken,
        activityId: trimmedActivityId,
        sessionId: trimmedSessionId,
        snapshot: nextSnapshot,
        bundleId: tokenBundleId,
        createdAt: typeof replaced?.createdAt === 'number' ? replaced.createdAt : now,
        lastSeenAt: now,
      });
      liveActivityTokensBySession[uiSessionToken] = filtered.slice(0, MAX_LIVE_ACTIVITY_TOKENS_PER_SESSION);
      return { ...current, liveActivityTokensBySession };
    });

    await registerLiveActivityTokenWithRelay(trimmedToken, undefined, tokenBundleId);
    if (replacedToken) {
      const store = await readTokensFromDisk();
      if (countLiveActivityTokenCopies(store.liveActivityTokensBySession, replacedToken) === 0) {
        await unregisterLiveActivityTokenWithRelay(replacedToken);
      }
    }
  };

  const removeLiveActivityToken = async (uiSessionToken, token) => {
    if (!uiSessionToken || typeof token !== 'string' || token.length === 0) return;
    let removed = false;
    await persistTokenUpdate((current) => {
      const liveActivityTokensBySession = pruneLiveActivityTokensBySession(
        current.liveActivityTokensBySession,
      );
      const existing = liveActivityTokensBySession[uiSessionToken] || [];
      const filtered = existing.filter((entry) => {
        if (entry.token !== token) return true;
        removed = true;
        return false;
      });
      if (filtered.length === 0) delete liveActivityTokensBySession[uiSessionToken];
      else liveActivityTokensBySession[uiSessionToken] = filtered;
      return { ...current, liveActivityTokensBySession };
    });
    if (!removed) return;
    const store = await readTokensFromDisk();
    if (countLiveActivityTokenCopies(store.liveActivityTokensBySession, token) === 0) {
      await unregisterLiveActivityTokenWithRelay(token);
    }
  };

  const removeLiveActivityTokens = async (tokensToRemove) => {
    const unique = [...new Set((tokensToRemove || []).filter((token) => typeof token === 'string' && token.length > 0))];
    if (unique.length === 0) return;
    const drop = new Set(unique);
    await persistTokenUpdate((current) => {
      const liveActivityTokensBySession = pruneLiveActivityTokensBySession(
        current.liveActivityTokensBySession,
      );
      for (const [uiSessionToken, entries] of Object.entries(liveActivityTokensBySession)) {
        const filtered = entries.filter((entry) => !drop.has(entry.token));
        if (filtered.length === 0) delete liveActivityTokensBySession[uiSessionToken];
        else liveActivityTokensBySession[uiSessionToken] = filtered;
      }
      return { ...current, liveActivityTokensBySession };
    });
  };

  // ---------------------------------------------------------------------------
  // Config (env first, then settings.apnsConfig) — mirrors resolveVapidSubject
  // ---------------------------------------------------------------------------

  const resolveApnsConfig = async () => {
    let keyId = trimmedEnv('YURI_APNS_KEY_ID');
    let teamId = trimmedEnv('YURI_APNS_TEAM_ID');
    let bundleId = trimmedEnv('YURI_APNS_BUNDLE_ID');
    let environment = (trimmedEnv('YURI_APNS_ENVIRONMENT') || '').toLowerCase();
    let p8 = normalizePem(process.env.YURI_APNS_P8 || '');

    const p8Path = trimmedEnv('YURI_APNS_P8_PATH');
    if (!p8 && p8Path) {
      try {
        p8 = (await fsPromises.readFile(p8Path, 'utf8')).trim();
      } catch (error) {
        console.warn('[APNs] Failed to read YURI_APNS_P8_PATH:', error?.message ?? error);
      }
    }

    if (!keyId || !teamId || !p8) {
      try {
        const settings = await readSettingsFromDiskMigrated();
        const stored = settings?.apnsConfig;
        if (stored && typeof stored === 'object') {
          keyId = keyId || (typeof stored.keyId === 'string' ? stored.keyId.trim() : null);
          teamId = teamId || (typeof stored.teamId === 'string' ? stored.teamId.trim() : null);
          bundleId = bundleId || (typeof stored.bundleId === 'string' ? stored.bundleId.trim() : null);
          environment = environment || (typeof stored.environment === 'string' ? stored.environment.toLowerCase() : '');
          if (!p8 && typeof stored.p8 === 'string') p8 = normalizePem(stored.p8);
        }
      } catch {
        // settings unavailable — fall through to the unconfigured result
      }
    }

    if (!keyId || !teamId || !p8) return null;

    return {
      keyId,
      teamId,
      p8,
      bundleId: bundleId || DEFAULT_BUNDLE_ID,
      environment: (environment || 'production') === 'production' ? 'production' : 'sandbox',
    };
  };

  // ---------------------------------------------------------------------------
  // JWT (ES256, JOSE/raw signature) + HTTP/2 send
  // ---------------------------------------------------------------------------

  const signApnsJwt = (config) => {
    const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: config.keyId })).toString('base64url');
    const claims = Buffer.from(
      JSON.stringify({ iss: config.teamId, iat: Math.floor(Date.now() / 1000) }),
    ).toString('base64url');
    const signingInput = `${header}.${claims}`;
    const signature = crypto
      .sign('sha256', Buffer.from(signingInput), { key: config.p8, dsaEncoding: 'ieee-p1363' })
      .toString('base64url');
    return `${signingInput}.${signature}`;
  };

  const getJwt = (config) => {
    const now = Date.now();
    if (cachedJwt && cachedJwt.keyId === config.keyId && now - cachedJwt.issuedAtMs < JWT_TTL_MS) {
      return cachedJwt.token;
    }
    const token = signApnsJwt(config);
    cachedJwt = { token, issuedAtMs: now, keyId: config.keyId };
    return token;
  };

  const buildBody = (payload) => {
    const data = payload && typeof payload.data === 'object' && payload.data ? payload.data : {};
    return JSON.stringify({
      aps: {
        alert: {
          title: typeof payload?.title === 'string' ? payload.title : undefined,
          body: typeof payload?.body === 'string' ? payload.body : undefined,
        },
        badge: Number.isFinite(payload?.badge) && payload.badge >= 0 ? Math.trunc(payload.badge) : undefined,
        sound: 'default',
        'thread-id': typeof payload?.tag === 'string' ? payload.tag : undefined,
        // Wakes the Notification Service Extension so it can refresh the home/lock-screen
        // widgets (attention count + unread dot) from the push, even when the app is closed.
        // No extra network call — just an extra key on the push we already send.
        'mutable-content': 1,
      },
      ...data,
    });
  };

  const sendOne = (client, deviceToken, body, jwt, config) =>
    new Promise((resolve) => {
      const headers = {
        ':method': 'POST',
        ':path': `/3/device/${deviceToken}`,
        authorization: `bearer ${jwt}`,
        'apns-topic': config.bundleId,
        'apns-push-type': 'alert',
        'apns-priority': '10',
      };
      // collapse-id dedups like web-push tags; APNs caps it at 64 UTF-8 bytes.
      // Keep legal values; omit anything over the limit (do not truncate mid-codepoint).
      const collapseId = apnsCollapseId(config.tag);
      if (collapseId) headers['apns-collapse-id'] = collapseId;

      let req;
      try {
        req = client.request(headers);
      } catch (error) {
        console.warn('[APNs] request open failed:', error?.message ?? error);
        resolve();
        return;
      }

      let status = 0;
      let responseBody = '';
      req.on('response', (resHeaders) => {
        status = Number(resHeaders[':status']) || 0;
      });
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        responseBody += chunk;
      });
      req.on('end', async () => {
        if (status === 200) {
          resolve();
          return;
        }
        let reason = '';
        try {
          reason = JSON.parse(responseBody)?.reason || '';
        } catch {
          // non-JSON error body
        }
        if (status === 410 || DEAD_TOKEN_REASONS.has(reason)) {
          await removeApnsTokenFromAllSessions(deviceToken);
        } else {
          console.warn(`[APNs] push failed status=${status} reason=${reason || 'unknown'}`);
        }
        resolve();
      });
      req.on('error', (error) => {
        console.warn('[APNs] request error:', error?.message ?? error);
        resolve();
      });
      req.end(body);
    });

  // Relay mode (default): the single APNs key lives in the isolated Push process, not on
  // each user's server. Custom Relay origins may serve Push at `/v1/push/*`. The
  // server just POSTs device tokens + generic text; Push signs + sends and reports which tokens
  // to drop. Direct mode (below) is the fallback for self-hosters who set YURI_APNS_*
  // and disable the relay.
  const buildRelayConfig = (url) => ({
    url,
    registerUrl: url.replace(/\/send$/, '/register-token'),
    liveActivityRegisterUrl: url.replace(/\/send$/, '/register-live-activity-token'),
    liveActivityUnregisterUrl: url.replace(/\/send$/, '/unregister-live-activity-token'),
    liveActivitySendUrl: url.replace(/\/send$/, '/live-activity'),
    environment:
      (trimmedEnv('YURI_APNS_ENVIRONMENT') || 'production').toLowerCase() === 'production'
        ? 'production'
        : 'sandbox',
  });

  const resolveRelayConfig = async () => {
    if (trimmedEnv('YURI_PUSH_RELAY_DISABLED') === 'true') return null;
    const explicit = trimmedEnv('YURI_PUSH_RELAY_URL');
    if (explicit) return buildRelayConfig(explicit);

    let relayWsUrl = DEFAULT_RELAY_URL;
    if (typeof resolveEffectiveRelayUrl === 'function') {
      try {
        const resolved = await resolveEffectiveRelayUrl();
        if (typeof resolved === 'string' && resolved.trim()) {
          if (derivePushSendUrlFromRelayUrl(resolved)) relayWsUrl = resolved.trim();
          else {
            console.warn('[Push relay] resolver returned a non-WebSocket URL; Push Relay unavailable');
            return null;
          }
        }
      } catch {
        console.warn('[Push relay] resolver failed; Push Relay unavailable');
        return null;
      }
    }
    const url = derivePushSendUrlFromRelayUrl(relayWsUrl);
    // The product Worker only forwards encrypted data; never send device tokens to it.
    if (!url || url === derivePushSendUrlFromRelayUrl(DEFAULT_RELAY_URL)) return null;
    return buildRelayConfig(url);
  };

  const sendViaRelay = async (deviceTokens, payload, relay) => {
    if (!Array.isArray(deviceTokens) || deviceTokens.length === 0) return;
    const title = typeof payload?.title === 'string' && payload.title.length > 0 ? payload.title : 'Yuri';
    const { privateKey, publicJwk } = await getOrCreateRelayKeypair();
    for (let start = 0; start < deviceTokens.length; start += MAX_RELAY_SEND_TOKENS) {
      const tokens = deviceTokens.slice(start, start + MAX_RELAY_SEND_TOKENS);
      const ts = Date.now();
      // Sign over the same canonical form the relay verifies: ts.sortedTokens.title.
      const sig = signRelayMessage(privateKey, `${ts}.${[...tokens].sort().join(',')}.${title}`);
      const requestBody = JSON.stringify({
        tokens,
        title,
        body: typeof payload?.body === 'string' ? payload.body : '',
        badge: Number.isFinite(payload?.badge) && payload.badge >= 0 ? Math.trunc(payload.badge) : undefined,
        collapseId: apnsCollapseId(payload?.tag),
        env: relay.environment,
        data: payload?.data && typeof payload.data === 'object' ? payload.data : undefined,
        publicKeyJwk: relayPublicJwk(publicJwk),
        ts,
        sig,
      });
      try {
        const res = await fetch(relay.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: requestBody,
        });
        if (!res.ok) {
          console.warn(`[APNs relay] send failed status=${res.status}`);
          continue;
        }
        const data = await res.json().catch(() => null);
        const results = Array.isArray(data?.results) ? data.results : [];
        for (const result of results) {
          if (result && result.drop === true && typeof result.token === 'string') {
            await removeApnsTokenFromAllSessions(result.token);
          }
        }
      } catch (error) {
        console.warn('[APNs relay] request failed:', error?.message ?? error);
      }
    }
  };

  const sendViaDirectApns = async (deviceTokens, payload) => {
    const config = await resolveApnsConfig();
    if (!config) {
      if (!warnedUnconfigured) {
        warnedUnconfigured = true;
        console.warn(
          '[APNs] Relay disabled and no direct config; set YURI_APNS_KEY_ID / YURI_APNS_TEAM_ID / YURI_APNS_P8 for direct send.',
        );
      }
      return;
    }

    const host = config.environment === 'production' ? APNS_HOST_PRODUCTION : APNS_HOST_SANDBOX;
    const jwt = getJwt(config);
    const body = buildBody(payload);
    const sendConfig = { ...config, tag: typeof payload?.tag === 'string' ? payload.tag : undefined };

    let client;
    try {
      client = http2.connect(host);
    } catch (error) {
      console.warn('[APNs] connect failed:', error?.message ?? error);
      return;
    }

    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        try {
          client.close();
        } catch {
          // ignore close errors
        }
        resolve();
      };
      client.on('error', (error) => {
        console.warn('[APNs] session error:', error?.message ?? error);
        finish();
      });
      Promise.all(
        deviceTokens.map((token) => sendOne(client, token, body, jwt, sendConfig)),
      ).finally(finish);
    });
  };

  const toLiveActivityUnixSeconds = (value, fallbackMs) => {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value > 1e12 ? value / 1000 : value;
    }
    return fallbackMs / 1000;
  };

  const nextLiveActivityEventVersion = (nowMs, previous, provided) => {
    const prior = typeof previous === 'number' && Number.isFinite(previous) ? previous : 0;
    let next = Math.max(Math.floor(nowMs), prior + 1);
    if (typeof provided === 'number' && Number.isFinite(provided) && provided > 0) {
      next = Math.max(next, Math.floor(provided));
    }
    return next;
  };

  const liveActivityDismissalDate = (status, nowMs) => {
    const extra = status === 'error'
      ? LIVE_ACTIVITY_ERROR_DISMISSAL_SECONDS
      : LIVE_ACTIVITY_COMPLETE_DISMISSAL_SECONDS;
    return Math.floor(nowMs / 1000) + extra;
  };

  // End carries dismissalDate only. Update (not sent here) would set staleDate = updatedAt+20min.
  const liveActivityPushDates = (event, status, updatedAtSeconds, nowMs) => {
    if (event === 'update') return { staleDate: updatedAtSeconds + LIVE_ACTIVITY_STALE_SECONDS };
    return { dismissalDate: liveActivityDismissalDate(status, nowMs) };
  };

  const liveActivityRelaySignMessage = ({ ts, tokens, event, contentState, dismissalDate, staleDate }) => {
    let message = `${ts}.${[...tokens].sort().join(',')}.${event}.${contentState.status}.${contentState.eventVersion}.${contentState.updatedAt}.${contentState.endedAt ?? ''}.${dismissalDate ?? ''}.${staleDate ?? ''}`;
    if (contentState.title !== undefined || contentState.workingCount !== undefined || contentState.items !== undefined) {
      message += `.${contentState.title ?? ''}.${contentState.workingCount ?? ''}.${JSON.stringify(contentState.items ?? [])}`;
    }
    return message;
  };

  const sendLiveActivityViaRelay = async (deviceTokens, payload, relay) => {
    if (!Array.isArray(deviceTokens) || deviceTokens.length === 0) return [];
    const accepted = [];
    const { privateKey, publicJwk } = await getOrCreateRelayKeypair();
    for (let start = 0; start < deviceTokens.length; start += MAX_RELAY_SEND_TOKENS) {
      const tokens = deviceTokens.slice(start, start + MAX_RELAY_SEND_TOKENS);
      const ts = Date.now();
      const sig = signRelayMessage(
        privateKey,
        liveActivityRelaySignMessage({
          ts,
          tokens,
          event: payload.event,
          contentState: payload.contentState,
          dismissalDate: payload.dismissalDate,
          staleDate: payload.staleDate,
        }),
      );
      const requestBody = {
        tokens,
        event: payload.event,
        contentState: payload.contentState,
        env: relay.environment,
        publicKeyJwk: relayPublicJwk(publicJwk),
        ts,
        sig,
      };
      if (payload.dismissalDate != null) requestBody.dismissalDate = payload.dismissalDate;
      if (payload.staleDate != null) requestBody.staleDate = payload.staleDate;
      try {
        const res = await fetch(relay.liveActivitySendUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(requestBody),
        });
        if (!res.ok) {
          console.warn(`[APNs relay] live-activity send failed status=${res.status}`);
          continue;
        }
        accepted.push(...tokens);
        const data = await res.json().catch(() => null);
        const results = Array.isArray(data?.results) ? data.results : [];
        for (const result of results) {
          if (result && result.drop === true && typeof result.token === 'string') {
            await removeLiveActivityTokens([result.token]);
          }
        }
      } catch (error) {
        console.warn('[APNs relay] live-activity request failed:', error?.message ?? error);
      }
    }
    return accepted;
  };

  const sendLiveActivityOne = (client, deviceToken, body, jwt, config) =>
    new Promise((resolve) => {
      const headers = {
        ':method': 'POST',
        ':path': `/3/device/${deviceToken}`,
        authorization: `bearer ${jwt}`,
        'apns-topic': `${config.bundleId}.push-type.liveactivity`,
        'apns-push-type': 'liveactivity',
        'apns-priority': '10',
      };

      let req;
      try {
        req = client.request(headers);
      } catch (error) {
        console.warn('[APNs] live-activity request open failed:', error?.message ?? error);
        resolve({ token: deviceToken, accepted: false });
        return;
      }

      let status = 0;
      let responseBody = '';
      req.on('response', (resHeaders) => {
        status = Number(resHeaders[':status']) || 0;
      });
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        responseBody += chunk;
      });
      req.on('end', async () => {
        if (status === 200) {
          resolve({ token: deviceToken, accepted: true });
          return;
        }
        let reason = '';
        try {
          reason = JSON.parse(responseBody)?.reason || '';
        } catch {
          // non-JSON error body
        }
        if (status === 410 || DEAD_TOKEN_REASONS.has(reason)) {
          await removeLiveActivityTokens([deviceToken]);
        } else {
          console.warn(`[APNs] live-activity push failed status=${status} reason=${reason || 'unknown'}`);
        }
        resolve({ token: deviceToken, accepted: false });
      });
      req.on('error', (error) => {
        console.warn('[APNs] live-activity request error:', error?.message ?? error);
        resolve({ token: deviceToken, accepted: false });
      });
      req.end(body);
    });

  const buildLiveActivityDirectBody = (payload) => {
    const aps = {
      timestamp: Math.floor(Date.now() / 1000),
      event: payload.event,
      'content-state': {
        status: payload.contentState.status,
        eventVersion: payload.contentState.eventVersion,
        updatedAt: payload.contentState.updatedAt,
        endedAt: payload.contentState.endedAt,
      },
    };
    if (payload.dismissalDate != null) aps['dismissal-date'] = payload.dismissalDate;
    if (payload.staleDate != null) aps['stale-date'] = payload.staleDate;
    return JSON.stringify({ aps });
  };

  const sendLiveActivityViaDirectApns = async (deviceTokens, payload) => {
    if (!Array.isArray(deviceTokens) || deviceTokens.length === 0) return [];
    const config = await resolveApnsConfig();
    if (!config) {
      if (!warnedUnconfigured) {
        warnedUnconfigured = true;
        console.warn(
          '[APNs] Relay disabled and no direct config; set YURI_APNS_KEY_ID / YURI_APNS_TEAM_ID / YURI_APNS_P8 for direct send.',
        );
      }
      return [];
    }

    const host = config.environment === 'production' ? APNS_HOST_PRODUCTION : APNS_HOST_SANDBOX;
    const jwt = getJwt(config);
    const body = buildLiveActivityDirectBody(payload);

    let client;
    try {
      client = http2.connect(host);
    } catch (error) {
      console.warn('[APNs] live-activity connect failed:', error?.message ?? error);
      return [];
    }

    const outcomes = await new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        try {
          client.close();
        } catch {
          // ignore close errors
        }
        resolve(value);
      };
      client.on('error', (error) => {
        console.warn('[APNs] live-activity session error:', error?.message ?? error);
        finish([]);
      });
      Promise.all(
        deviceTokens.map((token) => sendLiveActivityOne(client, token, body, jwt, config)),
      ).then((results) => finish(results), () => finish([]));
    });

    return (outcomes || []).filter((result) => result?.accepted).map((result) => result.token);
  };

  const collectLiveActivityEntriesForSession = (store, sessionId, now = Date.now()) => {
    const entries = [];
    const seen = new Set();
    for (const record of Object.values(pruneLiveActivityTokensBySession(store.liveActivityTokensBySession, now))) {
      for (const entry of record) {
        if (!liveActivityEntryCoversSession(entry, sessionId) || seen.has(entry.token)) continue;
        seen.add(entry.token);
        entries.push(entry);
      }
    }
    return entries;
  };

  // Shared Live Activity delivery path (relay register-then-send, or direct APNs).
  // Returns the tokens APNs accepted; callers decide what an accepted `end` means.
  const deliverLiveActivityPayload = async (tokens, payload, bundleIds) => {
    const accepted = [];
    const relay = await resolveRelayConfig();
    if (relay) {
      rememberLiveActivityRelayRegisterUrl(relay.liveActivityRegisterUrl);
      const outcomes = await mapWithBoundedConcurrency(
        tokens,
        RELAY_REGISTER_CONCURRENCY,
        async (token) => {
          const registered = await registerLiveActivityTokenWithRelay(token, relay, bundleIds.get(token));
          return registered ? token : null;
        },
      );
      const readyTokens = outcomes.filter((token) => typeof token === 'string');
      if (readyTokens.length > 0) {
        accepted.push(...await sendLiveActivityViaRelay(readyTokens, payload, relay));
      }
    } else {
      const config = await resolveApnsConfig();
      const compatible = tokens.filter((token) => !bundleIds.get(token) || bundleIds.get(token) === config?.bundleId);
      accepted.push(...await sendLiveActivityViaDirectApns(compatible, payload));
    }
    return accepted;
  };

  // Periodic refresh entrypoint (see live-activity-refresh-runtime.js). For every
  // persisted Live Activity entry the async `computeSnapshot(entry)` returns the
  // next snapshot items (unix seconds) or null to skip; unchanged snapshots send
  // nothing. Changed snapshots bump the aggregate event version, persist, and
  // deliver an `update` — or an `end` (clearing accepted tokens) once no row is
  // working anymore.
  const refreshLiveActivityTokens = async ({ computeSnapshot } = {}) => {
    if (typeof computeSnapshot !== 'function') return;
    const now = Date.now();
    const store = await readTokensFromDisk();
    const pruned = pruneLiveActivityTokensBySession(store.liveActivityTokensBySession, now);
    const entries = [];
    const seen = new Set();
    for (const record of Object.values(pruned)) {
      for (const entry of record) {
        if (seen.has(entry.token)) continue;
        seen.add(entry.token);
        entries.push(entry);
      }
    }
    if (entries.length === 0) return;

    const nextItemsByToken = new Map();
    for (const entry of entries) {
      let next = null;
      try {
        next = await computeSnapshot(entry);
      } catch {
        next = null;
      }
      if (next && Array.isArray(next.items)) nextItemsByToken.set(entry.token, next.items);
    }
    if (nextItemsByToken.size === 0) return;

    const planned = [];
    let nextVersion = 0;
    await persistTokenUpdate((current) => {
      const liveActivityTokensBySession = pruneLiveActivityTokensBySession(
        current.liveActivityTokensBySession,
        now,
      );
      const previous = current.liveActivityEventVersions?.[LIVE_ACTIVITY_AGGREGATE_SESSION_ID];
      nextVersion = nextLiveActivityEventVersion(now, previous);
      let plannedInRun = [];
      for (const [uiSessionToken, record] of Object.entries(liveActivityTokensBySession)) {
        const nextRecord = record.map((entry) => {
          const items = nextItemsByToken.get(entry.token);
          if (!items) return entry;
          plannedInRun.push({ token: entry.token, items });
          return { ...entry, snapshot: items };
        });
        liveActivityTokensBySession[uiSessionToken] = nextRecord;
      }
      planned.push(...plannedInRun);
      return {
        ...current,
        liveActivityTokensBySession,
        liveActivityEventVersions: {
          ...(current.liveActivityEventVersions || {}),
          [LIVE_ACTIVITY_AGGREGATE_SESSION_ID]: nextVersion,
        },
      };
    });
    if (planned.length === 0) return;

    // Entries with identical snapshots share one APNs payload.
    const signatureOf = (items) => items
      .map((item) => `${item.sessionId}\0${item.title}\0${item.status}\0${item.endedAt ?? ''}`)
      .join('\n');
    const groups = new Map();
    for (const plan of planned) {
      const working = plan.items.filter((item) => liveActivityItemIsWorking(item.status));
      const key = signatureOf(plan.items);
      const group = groups.get(key) ?? { items: plan.items, tokens: [] };
      group.tokens.push(plan.token);
      groups.set(key, group);
    }

    const updatedAtSeconds = now / 1000;
    const bundleIds = new Map(entries.map((entry) => [entry.token, entry.bundleId]));
    const tokensToEnd = [];
    for (const group of groups.values()) {
      const working = group.items.filter((item) => liveActivityItemIsWorking(item.status));
      const isEnd = working.length === 0;
      const status = isEnd
        ? (group.items.some((item) => item.status === 'error') ? 'error' : 'complete')
        : (working[0]?.status || 'working');
      const payload = {
        event: isEnd ? 'end' : 'update',
        contentState: contentStateFromSnapshot(
          group.items,
          status,
          nextVersion,
          updatedAtSeconds,
          isEnd ? updatedAtSeconds : undefined,
        ),
        ...liveActivityPushDates(isEnd ? 'end' : 'update', status, updatedAtSeconds, now),
      };
      let accepted = [];
      try {
        accepted = await deliverLiveActivityPayload(group.tokens, payload, bundleIds);
      } catch (error) {
        console.warn('[Live Activity] refresh failed:', error?.message ?? error);
        continue;
      }
      if (isEnd && accepted.length > 0) tokensToEnd.push(...accepted);
    }
    if (tokensToEnd.length > 0) await removeLiveActivityTokens(tokensToEnd);
  };

  const sendLiveActivityEnd = async ({ sessionId, status, eventVersion, endedAt, title } = {}) => {
    const trimmedSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!isLimitedId(trimmedSessionId, MAX_LIVE_ACTIVITY_ID_CHARS)) return;
    const nextStatus = LIVE_ACTIVITY_TERMINAL_STATUSES.has(status) ? status : undefined;
    const nextTitle = typeof title === 'string' ? title.trim().slice(0, 80) : '';
    if (!nextStatus && !nextTitle) return;

    const now = Date.now();
    let pendingEntries = [];
    let nextVersion = 0;
    let event = 'end';
    let snapshotForSend;
    await persistTokenUpdate((current) => {
      const liveActivityTokensBySession = pruneLiveActivityTokensBySession(
        current.liveActivityTokensBySession,
        now,
      );
      pendingEntries = collectLiveActivityEntriesForSession(
        { liveActivityTokensBySession },
        trimmedSessionId,
        now,
      );
      if (pendingEntries.length === 0) {
        return { ...current, liveActivityTokensBySession };
      }
      const previous = current.liveActivityEventVersions?.[trimmedSessionId]
        ?? current.liveActivityEventVersions?.[LIVE_ACTIVITY_AGGREGATE_SESSION_ID];
      nextVersion = nextLiveActivityEventVersion(now, previous, eventVersion);
      const endedAtSeconds = toLiveActivityUnixSeconds(endedAt, now);
      for (const [uiSession, record] of Object.entries(liveActivityTokensBySession)) {
        liveActivityTokensBySession[uiSession] = record.map((entry) => {
          if (!liveActivityEntryCoversSession(entry, trimmedSessionId)) return entry;
          if (!Array.isArray(entry.snapshot) || entry.snapshot.length === 0) return entry;
          const snapshot = entry.snapshot.map((item) => {
            if (item.sessionId !== trimmedSessionId) return item;
            const patched = { ...item };
            if (nextTitle) patched.title = nextTitle;
            if (nextStatus) {
              patched.status = nextStatus;
              patched.endedAt = endedAtSeconds;
            }
            return patched;
          });
          snapshotForSend = snapshot;
          return { ...entry, snapshot };
        });
      }
      const working = Array.isArray(snapshotForSend)
        ? snapshotForSend.filter((item) => liveActivityItemIsWorking(item.status))
        : [];
      event = nextStatus && working.length === 0 ? 'end' : 'update';
      if (!nextStatus) event = 'update';
      return {
        ...current,
        liveActivityTokensBySession,
        liveActivityEventVersions: {
          ...(current.liveActivityEventVersions || {}),
          [trimmedSessionId]: nextVersion,
          [LIVE_ACTIVITY_AGGREGATE_SESSION_ID]: nextVersion,
        },
      };
    });
    if (pendingEntries.length === 0) return;
    if (!nextStatus && !(Array.isArray(snapshotForSend) && snapshotForSend.length > 0)) return;

    const updatedAt = now / 1000;
    const endedAtSeconds = toLiveActivityUnixSeconds(endedAt, now);
    const aggregateStatus = event === 'end'
      ? (nextStatus || 'complete')
      : (Array.isArray(snapshotForSend)
        ? (snapshotForSend.some((item) => liveActivityItemIsWorking(item.status))
          ? (snapshotForSend.find((item) => liveActivityItemIsWorking(item.status))?.status || 'working')
          : (nextStatus || 'working'))
        : (nextStatus || 'working'));
    const contentState = Array.isArray(snapshotForSend) && snapshotForSend.length > 0
      ? contentStateFromSnapshot(
        snapshotForSend,
        aggregateStatus,
        nextVersion,
        updatedAt,
        event === 'end' ? endedAtSeconds : undefined,
      )
      : {
        status: nextStatus || 'complete',
        eventVersion: nextVersion,
        updatedAt,
        ...(event === 'end' ? { endedAt: endedAtSeconds } : {}),
      };
    const payload = {
      event,
      contentState,
      ...liveActivityPushDates(event, contentState.status, updatedAt, now),
    };

    const tokens = pendingEntries.map((entry) => entry.token);
    let accepted = [];
    try {
      accepted = await deliverLiveActivityPayload(tokens, payload, new Map(pendingEntries.map((entry) => [entry.token, entry.bundleId])));
    } catch (error) {
      console.warn('[Live Activity] end failed:', error?.message ?? error);
      return;
    }

    if (event === 'end' && accepted.length > 0) {
      await removeLiveActivityTokens(accepted);
    }
  };

  // NOT gated on UI visibility (unlike web push). A backgrounded WKWebView can't reliably
  // report "hidden" before iOS suspends it, so a visibility gate wrongly suppressed
  // background push for short responses. Instead we always send, and rely on iOS to NOT
  // display the alert while the app is foreground (presentationOptions: [] in
  // capacitor.config) — so there is no notification when the app is active, with no race.
  const reRegisterAllTokens = async () => {
    const relay = await resolveRelayConfig();
    if (!relay) {
      return { attempted: 0, succeeded: 0, failed: 0 };
    }
    const store = await readTokensFromDisk();
    const entries = listUniqueTokenEntries(store);
    boundRegistrationCache(relay.registerUrl, entries);
    const outcomes = await mapWithBoundedConcurrency(
      entries,
      RELAY_REGISTER_CONCURRENCY,
      (entry) => registerTokenWithRelay(entry.deviceToken, entry.platform, relay, entry.bundleId),
    );
    let succeeded = 0;
    let failed = 0;
    for (const ok of outcomes) {
      if (ok) succeeded += 1;
      else failed += 1;
    }
    return { attempted: entries.length, succeeded, failed };
  };

  // Group ready device tokens by app locale so each batch can carry a localized title.
  // Relay signatures cover title, so mixed-locale tokens must not share one send body.
  const groupTokensByLocale = (entries) => {
    const groups = new Map();
    for (const entry of entries) {
      const locale = entry?.locale ? normalizeApnsLocale(entry.locale) : APNS_DEFAULT_LOCALE;
      const token = entry?.deviceToken;
      if (typeof token !== 'string' || token.length === 0) continue;
      const key = `${locale}:${entry.routeBinding ?? ''}`;
      let group = groups.get(key);
      if (!group) groups.set(key, group = { locale, routeBinding: entry.routeBinding, tokens: [] });
      group.tokens.push(token);
    }
    return groups.values();
  };

  const payloadForGroup = (payload, { locale, routeBinding }) => {
    const localized = localizeApnsPayload(payload, locale);
    if (!routeBinding) return localized;
    return { ...localized, data: { ...localized.data, ...payload.scheduleTarget, routeBinding } };
  };

  const sendApnsToAllUiSessions = async (payload, options = {}) => {
    const store = await readTokensFromDisk();
    let uniqueEntries = listUniqueTokenEntries(store).filter(entry => !options.boundOnly || entry.routeBinding);
    if (uniqueEntries.some(entry => entry.routeBinding)) {
      const settings = await readSettingsFromDiskMigrated().catch(() => null);
      if (!settings || settings.nativeNotificationsEnabled === false) uniqueEntries = uniqueEntries.filter(entry => !entry.routeBinding);
    }
    if (uniqueEntries.length === 0) return;

    const relay = await resolveRelayConfig();
    if (relay) {
      boundRegistrationCache(relay.registerUrl, uniqueEntries);
      const outcomes = await mapWithBoundedConcurrency(
        uniqueEntries,
        RELAY_REGISTER_CONCURRENCY,
        async (entry) => {
          const registered = await registerTokenWithRelay(entry.deviceToken, entry.platform, relay, entry.bundleId);
          return registered ? entry : null;
        },
      );
      const readyEntries = [];
      const readySeen = new Set();
      for (const entry of outcomes) {
        if (!entry?.deviceToken || readySeen.has(entry.deviceToken)) continue;
        readySeen.add(entry.deviceToken);
        readyEntries.push(entry);
      }
      if (readyEntries.length === 0) return;
      for (const group of groupTokensByLocale(readyEntries)) {
        await sendViaRelay(group.tokens, payloadForGroup(payload, group), relay);
      }
      return;
    }
    const config = await resolveApnsConfig();
    const byLocale = groupTokensByLocale(uniqueEntries.filter((entry) => !entry.bundleId || entry.bundleId === config?.bundleId));
    for (const group of byLocale) {
      await sendViaDirectApns(group.tokens, payloadForGroup(payload, group));
    }
  };

  return {
    addOrUpdateApnsToken,
    removeApnsToken,
    removeApnsTokenFromAllSessions,
    addOrUpdateLiveActivityToken,
    removeLiveActivityToken,
    sendLiveActivityEnd,
    refreshLiveActivityTokens,
    sendApnsToAllUiSessions,
    reRegisterAllTokens,
    resolveApnsConfig,
    // exposed for tests
    signApnsJwt,
  };
};
