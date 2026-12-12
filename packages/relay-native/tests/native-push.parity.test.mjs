import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { DatabaseSync } from 'node:sqlite';
import {
  allocateFreePort,
  buildLiveActivityBody,
  buildLiveRegisterBody,
  buildRegisterBody,
  buildSendBody,
  buildUnregisterLiveBody,
  buildWsRoute,
  createApnsKeyPair,
  createIdentity,
  createTempDir,
  createWsTracker,
  hexToken,
  httpRequest,
  requireNativeBinary,
  runCliSync,
  spawnRelayProcess,
  startMockApnsServer,
  verifyApnsJwt,
} from './helpers.mjs';

const processes = [];
const mockServers = [];
const tempDirs = [];
const ws = createWsTracker();

const trackTempDir = (prefix = 'yuri-push-native-') => {
  const dir = createTempDir(prefix);
  tempDirs.push(dir);
  return dir;
};

const startMockApns = async (responder) => {
  const server = await startMockApnsServer(responder);
  mockServers.push(server);
  return server;
};

const basePushEnv = (apnsKey, mockApns, dbPath, extra = {}) => ({
  YURI_PUSH_RELAY_APNS_KEY_ID: 'KEYID12345',
  YURI_PUSH_RELAY_APNS_TEAM_ID: 'TEAMID1234',
  YURI_PUSH_RELAY_APNS_BUNDLE_ID: 'com.yee94.yuri',
  YURI_PUSH_RELAY_APNS_P8: apnsKey.p8,
  YURI_PUSH_RELAY_APNS_ENDPOINT_OVERRIDE: mockApns.endpoint,
  YURI_PUSH_RELAY_DATABASE_PATH: dbPath,
  ...extra,
});

const startPushRelay = async (env = {}, args = []) => {
  const binary = requireNativeBinary('yuri-push-relay');
  const proc = await spawnRelayProcess({ binary, args, env });
  processes.push(proc);
  return proc;
};

const startCombinedRelay = async (env = {}, args = []) => {
  const binary = requireNativeBinary('yuri-relay');
  const proc = await spawnRelayProcess({ binary, args, env });
  processes.push(proc);
  return proc;
};

afterEach(async () => {
  await ws.closeAll();
  await Promise.all(processes.splice(0).map((proc) => proc.stop()));
  await Promise.all(mockServers.splice(0).map((server) => server.stop()));
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('native yuri-push-relay standalone contract', () => {
  it('supports CLI flags, healthcheck, /healthz, /readyz, and rejects missing APNs config', async () => {
    const binary = requireNativeBinary('yuri-push-relay');

    const help = runCliSync(binary, ['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage: yuri-push-relay');

    const version = runCliSync(binary, ['--version']);
    expect(version.status).toBe(0);
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);

    const missingConfig = runCliSync(binary, ['--port', '0'], {
      env: {
        YURI_PUSH_RELAY_APNS_KEY_ID: undefined,
        YURI_PUSH_RELAY_APNS_TEAM_ID: undefined,
        YURI_PUSH_RELAY_APNS_BUNDLE_ID: undefined,
        YURI_PUSH_RELAY_APNS_P8: undefined,
        YURI_PUSH_RELAY_APNS_P8_PATH: undefined,
      },
    });
    expect(missingConfig.status).toBe(1);

    const dir = trackTempDir();
    const apnsKey = createApnsKeyPair();
    const mockApns = await startMockApns();
    const relay = await startPushRelay(basePushEnv(apnsKey, mockApns, path.join(dir, 'tokens.sqlite')));

    for (const pathname of ['/healthz', '/readyz']) {
      const getRes = await httpRequest(relay.httpBaseUrl, pathname, { method: 'GET' });
      expect(getRes.status).toBe(200);
      expect(getRes.headers['cache-control']).toBe('no-store');
      expect(getRes.json).toEqual({ status: 'ok' });

      const headRes = await httpRequest(relay.httpBaseUrl, pathname, { method: 'HEAD' });
      expect(headRes.status).toBe(200);
      expect(headRes.headers['cache-control']).toBe('no-store');
      expect(headRes.body).toBe('');
    }

    expect((await httpRequest(relay.httpBaseUrl, '/v1/push/send', { method: 'GET' })).status).toBe(404);
    expect((await httpRequest(relay.httpBaseUrl, '/v1/push/unknown', { method: 'POST', body: {} })).status).toBe(404);

    const hcOk = runCliSync(binary, ['--host', '127.0.0.1', '--port', String(relay.port), '--healthcheck']);
    expect(hcOk.status).toBe(0);

    const closedPort = await allocateFreePort();
    const hcFail = runCliSync(binary, ['--host', '127.0.0.1', '--port', String(closedPort), '--healthcheck']);
    expect(hcFail.status).toBe(1);
  });

  it('handles all 5 push routes, signs verifiable ES256 APNs JWTs, formats topics/payloads, and cleans up after live-activity end', async () => {
    const dir = trackTempDir();
    const apnsKey = createApnsKeyPair();
    const mockApns = await startMockApns();
    const relay = await startPushRelay(basePushEnv(apnsKey, mockApns, path.join(dir, 'tokens.sqlite')));

    const host = createIdentity();
    const otherHost = createIdentity();
    const alertToken = hexToken('alert-device-1');
    const liveToken = hexToken('live-activity-1');
    const liveUnregToken = hexToken('live-activity-unreg');

    // 1) register-token + idempotent replay
    const regPayload = buildRegisterBody(host, alertToken);
    expect(await httpRequest(relay.httpBaseUrl, '/v1/push/register-token', { method: 'POST', body: regPayload }))
      .toMatchObject({ status: 200, json: { ok: true } });
    expect(await httpRequest(relay.httpBaseUrl, '/v1/push/register-token', { method: 'POST', body: regPayload }))
      .toMatchObject({ status: 200, json: { ok: true } });

    // 2) send alert push & verify APNs request + ES256 JWT
    const sendRes = await httpRequest(relay.httpBaseUrl, '/v1/push/send', {
      method: 'POST',
      body: buildSendBody(host, [alertToken], {
        title: 'Task finished',
        body: 'Build succeeded',
        badge: 3,
        collapseId: 'session-42',
        env: 'production',
        data: { sessionId: 'ses_42' },
      }),
    });
    expect(sendRes).toMatchObject({
      status: 200,
      json: { results: [{ token: alertToken, ok: true }] },
    });
    expect(mockApns.requests).toHaveLength(1);
    const alertCall = mockApns.requests[0];
    expect(alertCall.method).toBe('POST');
    expect(alertCall.url).toBe(`/3/device/${alertToken}`);
    expect(alertCall.headers['apns-topic']).toBe('com.yee94.yuri');
    expect(alertCall.headers['apns-push-type']).toBe('alert');
    expect(alertCall.headers['apns-priority']).toBe('10');
    expect(alertCall.headers['apns-collapse-id']).toBe('session-42');
    const jwtCheck = verifyApnsJwt(alertCall.headers.authorization, apnsKey.publicKey);
    expect(jwtCheck.valid).toBe(true);
    expect(jwtCheck.header).toMatchObject({ alg: 'ES256', kid: 'KEYID12345' });
    expect(jwtCheck.claims).toMatchObject({ iss: 'TEAMID1234', iat: expect.any(Number) });
    expect(alertCall.json).toEqual({
      aps: {
        alert: { title: 'Task finished', body: 'Build succeeded' },
        sound: 'default',
        'mutable-content': 1,
        badge: 3,
        'thread-id': 'session-42',
      },
      sessionId: 'ses_42',
    });

    // 3) register-live-activity-token
    expect(await httpRequest(relay.httpBaseUrl, '/v1/push/register-live-activity-token', {
      method: 'POST',
      body: buildLiveRegisterBody(host, liveToken),
    })).toMatchObject({ status: 200, json: { ok: true } });

    expect(await httpRequest(relay.httpBaseUrl, '/v1/push/register-live-activity-token', {
      method: 'POST',
      body: buildLiveRegisterBody(host, liveUnregToken),
    })).toMatchObject({ status: 200, json: { ok: true } });

    // 4) live-activity update
    mockApns.clear();
    const updateRes = await httpRequest(relay.httpBaseUrl, '/v1/push/live-activity', {
      method: 'POST',
      body: buildLiveActivityBody(host, [liveToken], {
        event: 'update',
        status: 'working',
        eventVersion: 2,
        updatedAt: 1_700_000_010_000,
        staleDate: 1_700_000_600,
        title: 'Compiling workspace',
        workingCount: 2,
        items: [{ sessionID: 'ses_1', title: 'Build', status: 'working', startedAt: 1_700_000_000_000 }],
      }),
    });
    expect(updateRes).toMatchObject({
      status: 200,
      json: { results: [{ token: liveToken, ok: true }] },
    });
    expect(mockApns.requests).toHaveLength(1);
    const liveUpdateCall = mockApns.requests[0];
    expect(liveUpdateCall.headers['apns-topic']).toBe('com.yee94.yuri.push-type.liveactivity');
    expect(liveUpdateCall.headers['apns-push-type']).toBe('liveactivity');
    expect(liveUpdateCall.headers['apns-priority']).toBe('10');
    expect(liveUpdateCall.headers['apns-collapse-id']).toBeUndefined();
    expect(verifyApnsJwt(liveUpdateCall.headers.authorization, apnsKey.publicKey).valid).toBe(true);
    expect(liveUpdateCall.json).toEqual({
      aps: {
        timestamp: expect.any(Number),
        event: 'update',
        'stale-date': 1_700_000_600,
        'content-state': {
          status: 'working',
          eventVersion: 2,
          updatedAt: 1_700_000_010_000,
          title: 'Compiling workspace',
          workingCount: 2,
          items: [{ sessionID: 'ses_1', title: 'Build', status: 'working', startedAt: 1_700_000_000_000 }],
        },
      },
    });

    // 5) live-activity end automatically deletes token on success
    mockApns.clear();
    const endRes = await httpRequest(relay.httpBaseUrl, '/v1/push/live-activity', {
      method: 'POST',
      body: buildLiveActivityBody(host, [liveToken], {
        event: 'end',
        status: 'complete',
        eventVersion: 3,
        updatedAt: 1_700_000_020_000,
        endedAt: 1_700_000_020_001,
        dismissalDate: 1_700_000_900,
      }),
    });
    expect(endRes).toMatchObject({
      status: 200,
      json: { results: [{ token: liveToken, ok: true }] },
    });
    expect(mockApns.requests).toHaveLength(1);
    expect(mockApns.requests[0].json.aps['dismissal-date']).toBe(1_700_000_900);

    // Sending again to ended token does not call APNs and reports ok: false
    mockApns.clear();
    const afterEnd = await httpRequest(relay.httpBaseUrl, '/v1/push/live-activity', {
      method: 'POST',
      body: buildLiveActivityBody(host, [liveToken], { event: 'update' }),
    });
    expect(afterEnd).toMatchObject({
      status: 200,
      json: { results: [{ token: liveToken, ok: false }] },
    });
    expect(mockApns.requests).toHaveLength(0);

    // 6) unregister-live-activity-token rejects foreign serverId (401) and deletes for owner
    const foreignUnreg = await httpRequest(relay.httpBaseUrl, '/v1/push/unregister-live-activity-token', {
      method: 'POST',
      body: buildUnregisterLiveBody(otherHost, liveUnregToken),
    });
    expect(foreignUnreg).toMatchObject({ status: 401, json: { error: 'invalid_signature' } });

    const ownerUnreg = await httpRequest(relay.httpBaseUrl, '/v1/push/unregister-live-activity-token', {
      method: 'POST',
      body: buildUnregisterLiveBody(host, liveUnregToken),
    });
    expect(ownerUnreg).toMatchObject({ status: 200, json: { ok: true } });

    mockApns.clear();
    const afterUnreg = await httpRequest(relay.httpBaseUrl, '/v1/push/live-activity', {
      method: 'POST',
      body: buildLiveActivityBody(host, [liveUnregToken], { event: 'update' }),
    });
    expect(afterUnreg).toMatchObject({
      status: 200,
      json: { results: [{ token: liveUnregToken, ok: false }] },
    });
    expect(mockApns.requests).toHaveLength(0);
  });

  it('rejects bad signatures, expired timestamps, replays (401), invalid bodies (400), and >16KiB payloads (413)', async () => {
    const dir = trackTempDir();
    const apnsKey = createApnsKeyPair();
    const mockApns = await startMockApns();
    const relay = await startPushRelay(basePushEnv(apnsKey, mockApns, path.join(dir, 'tokens.sqlite')));

    const host = createIdentity();
    const otherHost = createIdentity();
    const token = hexToken('security-check');

    // Invalid JSON -> 400
    expect(await httpRequest(relay.httpBaseUrl, '/v1/push/register-token', {
      method: 'POST',
      body: '{not-valid-json',
    })).toMatchObject({ status: 400, json: { error: 'invalid_request' } });

    // Invalid token format -> 400
    expect(await httpRequest(relay.httpBaseUrl, '/v1/push/register-token', {
      method: 'POST',
      body: buildRegisterBody(host, 'not-a-64-hex-token'),
    })).toMatchObject({ status: 400, json: { error: 'invalid_request' } });

    // Reserved "aps" data key -> 400
    expect(await httpRequest(relay.httpBaseUrl, '/v1/push/send', {
      method: 'POST',
      body: buildSendBody(host, [token], { data: { aps: 'forbidden' } }),
    })).toMatchObject({ status: 400, json: { error: 'invalid_request' } });

    // Payload > 16KiB -> 413
    const oversizeBody = JSON.stringify({ padding: 'x'.repeat(17 * 1024) });
    expect(await httpRequest(relay.httpBaseUrl, '/v1/push/register-token', {
      method: 'POST',
      body: oversizeBody,
    })).toMatchObject({ status: 413, json: { error: 'payload_too_large' } });

    // Bad signature -> 401
    expect(await httpRequest(relay.httpBaseUrl, '/v1/push/register-token', {
      method: 'POST',
      body: buildRegisterBody(host, token, { sig: crypto.randomBytes(64).toString('base64url') }),
    })).toMatchObject({ status: 401, json: { error: 'invalid_signature' } });

    // Expired timestamp (> default 300_000ms skew window) -> 401
    expect(await httpRequest(relay.httpBaseUrl, '/v1/push/register-token', {
      method: 'POST',
      body: buildRegisterBody(host, token, { ts: Date.now() - 400_000 }),
    })).toMatchObject({ status: 401, json: { error: 'timestamp' } });

    // Register legitimately, then verify replay rejection on /v1/push/send and /v1/push/live-activity
    expect((await httpRequest(relay.httpBaseUrl, '/v1/push/register-token', {
      method: 'POST',
      body: buildRegisterBody(host, token),
    })).status).toBe(200);

    // Cross-server isolation: otherHost cannot push to host's token
    mockApns.clear();
    expect(await httpRequest(relay.httpBaseUrl, '/v1/push/send', {
      method: 'POST',
      body: buildSendBody(otherHost, [token]),
    })).toMatchObject({ status: 200, json: { results: [{ token, ok: false }] } });
    expect(mockApns.requests).toHaveLength(0);

    // Send replay -> 401 { error: 'replay' }
    const sendPayload = buildSendBody(host, [token]);
    expect((await httpRequest(relay.httpBaseUrl, '/v1/push/send', { method: 'POST', body: sendPayload })).status).toBe(200);
    expect(await httpRequest(relay.httpBaseUrl, '/v1/push/send', { method: 'POST', body: sendPayload }))
      .toMatchObject({ status: 401, json: { error: 'replay' } });

    // Live activity replay -> 401 { error: 'replay' }
    const livePayload = buildLiveActivityBody(host, [token], { event: 'update' });
    expect((await httpRequest(relay.httpBaseUrl, '/v1/push/live-activity', { method: 'POST', body: livePayload })).status).toBe(200);
    expect(await httpRequest(relay.httpBaseUrl, '/v1/push/live-activity', { method: 'POST', body: livePayload }))
      .toMatchObject({ status: 401, json: { error: 'replay' } });
  });

  it('drops dead tokens on APNs 410 or BadDeviceToken and returns drop: true once', async () => {
    const dir = trackTempDir();
    const apnsKey = createApnsKeyPair();
    const goneToken = `${'1'.repeat(62)}aa`;
    const badToken = `${'2'.repeat(62)}bb`;
    const okToken = `${'3'.repeat(62)}cc`;

    const mockApns = await startMockApns((req) => {
      if (req.token === goneToken) return { status: 410, body: { reason: 'Unregistered' } };
      if (req.token === badToken) return { status: 400, body: { reason: 'BadDeviceToken' } };
      return { status: 200, body: {} };
    });

    const relay = await startPushRelay(basePushEnv(apnsKey, mockApns, path.join(dir, 'tokens.sqlite')));
    const host = createIdentity();

    for (const token of [goneToken, badToken, okToken]) {
      expect((await httpRequest(relay.httpBaseUrl, '/v1/push/register-token', {
        method: 'POST',
        body: buildRegisterBody(host, token),
      })).status).toBe(200);
    }

    const firstSend = await httpRequest(relay.httpBaseUrl, '/v1/push/send', {
      method: 'POST',
      body: buildSendBody(host, [goneToken, badToken, okToken]),
    });
    expect(firstSend).toMatchObject({
      status: 200,
      json: {
        results: [
          { token: goneToken, ok: false, drop: true },
          { token: badToken, ok: false, drop: true },
          { token: okToken, ok: true },
        ],
      },
    });

    // Dead tokens were deleted; second send must only hit APNs for okToken
    mockApns.clear();
    const secondSend = await httpRequest(relay.httpBaseUrl, '/v1/push/send', {
      method: 'POST',
      body: buildSendBody(host, [goneToken, badToken, okToken]),
    });
    expect(secondSend).toMatchObject({
      status: 200,
      json: {
        results: [
          { token: goneToken, ok: false },
          { token: badToken, ok: false },
          { token: okToken, ok: true },
        ],
      },
    });
    expect(mockApns.requests.map((r) => r.token)).toEqual([okToken]);
  });

  it('enforces multi-app bundleId allowlist, 409 app_mismatch, 400 unsupported_app, and per-app signing keys', async () => {
    const dir = trackTempDir();
    const primaryKey = createApnsKeyPair();
    const secondaryKey = createApnsKeyPair();
    const mockApns = await startMockApns();

    const relay = await startPushRelay(basePushEnv(primaryKey, mockApns, path.join(dir, 'tokens.sqlite'), {
      YURI_PUSH_RELAY_APNS_BUNDLE_ID: 'com.example.primary',
      YURI_PUSH_RELAY_APNS_KEY_ID: 'PRIMARYKEY',
      YURI_PUSH_RELAY_APNS_TEAM_ID: 'PRIMARYTEAM',
      YURI_PUSH_RELAY_APNS_APPS_JSON: JSON.stringify([
        {
          bundleId: 'com.example.secondary',
          keyId: 'SECONDKEY1',
          teamId: 'SECONDTEAM',
          p8: secondaryKey.p8,
        },
      ]),
    }));

    const host = createIdentity();
    const secondaryToken = hexToken('multi-app-secondary');

    // Unsupported app -> 400 unsupported_app
    expect(await httpRequest(relay.httpBaseUrl, '/v1/push/register-token', {
      method: 'POST',
      body: buildRegisterBody(host, secondaryToken, { bundleId: 'com.example.unknown' }),
    })).toMatchObject({ status: 400, json: { error: 'unsupported_app' } });

    // Register secondary app -> 200
    expect(await httpRequest(relay.httpBaseUrl, '/v1/push/register-token', {
      method: 'POST',
      body: buildRegisterBody(host, secondaryToken, { bundleId: 'com.example.secondary' }),
    })).toMatchObject({ status: 200, json: { ok: true } });

    // Re-registering same token under different bundleId -> 409 app_mismatch
    expect(await httpRequest(relay.httpBaseUrl, '/v1/push/register-token', {
      method: 'POST',
      body: buildRegisterBody(host, secondaryToken, { bundleId: 'com.example.primary' }),
    })).toMatchObject({ status: 409, json: { error: 'app_mismatch' } });

    // Send alert + live activity to secondaryToken -> signed by secondaryKey with secondary apns-topic
    mockApns.clear();
    expect(await httpRequest(relay.httpBaseUrl, '/v1/push/send', {
      method: 'POST',
      body: buildSendBody(host, [secondaryToken]),
    })).toMatchObject({ status: 200, json: { results: [{ token: secondaryToken, ok: true }] } });

    expect(await httpRequest(relay.httpBaseUrl, '/v1/push/live-activity', {
      method: 'POST',
      body: buildLiveActivityBody(host, [secondaryToken], { event: 'update' }),
    })).toMatchObject({ status: 200, json: { results: [{ token: secondaryToken, ok: true }] } });

    expect(mockApns.requests).toHaveLength(2);
    expect(mockApns.requests[0].headers['apns-topic']).toBe('com.example.secondary');
    expect(mockApns.requests[1].headers['apns-topic']).toBe('com.example.secondary.push-type.liveactivity');
    for (const call of mockApns.requests) {
      const check = verifyApnsJwt(call.headers.authorization, secondaryKey.publicKey);
      expect(check.valid).toBe(true);
      expect(check.header.kid).toBe('SECONDKEY1');
      expect(check.claims.iss).toBe('SECONDTEAM');
    }
  });

  it('persists SQLite push_tokens across restart and maintains bidirectional compatibility with the legacy Node schema', async () => {
    const dir = trackTempDir();
    const dbPath = path.join(dir, 'tokens.sqlite');
    const apnsKey = createApnsKeyPair();
    const mockApns = await startMockApns();
    const env = basePushEnv(apnsKey, mockApns, dbPath, {
      YURI_PUSH_RELAY_APNS_APPS_JSON: JSON.stringify([{ bundleId: 'com.example.extra' }]),
    });

    const host = createIdentity();
    const rustToken = hexToken('persisted-by-rust');
    const legacyToken = hexToken('persisted-by-legacy-node');

    // Phase 1: Rust writes token with bundleId, then stops gracefully
    const firstRun = await startPushRelay(env);
    expect(await httpRequest(firstRun.httpBaseUrl, '/v1/push/register-token', {
      method: 'POST',
      body: buildRegisterBody(host, rustToken, { bundleId: 'com.example.extra' }),
    })).toMatchObject({ status: 200, json: { ok: true } });
    await firstRun.stop();

    // Phase 2: Exercise the SQL used by the retired Node store against the Rust-written DB.
    const legacyStore = new DatabaseSync(dbPath);
    try {
      const count = legacyStore.prepare('SELECT COUNT(*) AS n FROM push_tokens');
      expect(count.get().n).toBe(1);
      expect(legacyStore.prepare(`SELECT server_id AS serverId, platform, updated_at AS updatedAt, bundle_id AS bundleId
        FROM push_tokens WHERE token = ?`).get(rustToken)).toMatchObject({
        serverId: host.serverId,
        platform: 'ios',
        bundleId: 'com.example.extra',
        updatedAt: expect.any(Number),
      });
      legacyStore.prepare(`INSERT INTO push_tokens (token, server_id, platform, updated_at, bundle_id) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(token) DO UPDATE SET server_id = excluded.server_id, platform = excluded.platform,
          updated_at = excluded.updated_at, bundle_id = excluded.bundle_id`)
        .run(legacyToken, host.serverId, 'ios', Date.now(), 'com.yee94.yuri');
      expect(count.get().n).toBe(2);
    } finally {
      legacyStore.close();
    }

    // Phase 3: Rust restarts on same DB and delivers pushes to both tokens
    const secondRun = await startPushRelay(env);
    mockApns.clear();
    const sendRes = await httpRequest(secondRun.httpBaseUrl, '/v1/push/send', {
      method: 'POST',
      body: buildSendBody(host, [rustToken, legacyToken]),
    });
    expect(sendRes).toMatchObject({
      status: 200,
      json: {
        results: [
          { token: rustToken, ok: true },
          { token: legacyToken, ok: true },
        ],
      },
    });
    expect(mockApns.requests).toHaveLength(2);
    const byToken = new Map(mockApns.requests.map((r) => [r.token, r]));
    expect(byToken.get(rustToken).headers['apns-topic']).toBe('com.example.extra');
    expect(byToken.get(legacyToken).headers['apns-topic']).toBe('com.yee94.yuri');
  });
});

describe('native yuri-relay combined mode (Layer 1 WS + /v1/push/*)', () => {
  it('mounts /v1/push/* alongside Layer 1 WebSocket routing on a single port when APNs env is configured', async () => {
    const dir = trackTempDir();
    const apnsKey = createApnsKeyPair();
    const mockApns = await startMockApns();
    const relay = await startCombinedRelay(basePushEnv(apnsKey, mockApns, path.join(dir, 'combined.sqlite')));

    expect(relay.startupJson).toMatchObject({ status: 'ok', push: true });

    // Health endpoints belong to relay and return 200
    expect(await httpRequest(relay.httpBaseUrl, '/healthz')).toMatchObject({ status: 200, json: { status: 'ok' } });
    expect(await httpRequest(relay.httpBaseUrl, '/readyz')).toMatchObject({ status: 200, json: { status: 'ok' } });
    expect((await httpRequest(relay.httpBaseUrl, '/v1/push/nonexistent', { method: 'POST', body: {} })).status).toBe(404);

    // Layer 1 WebSocket forwarding works on the same port
    const host = createIdentity();
    const control = await ws.open(buildWsRoute(relay.wsUrl, host.params('host-control')));
    expect(await ws.nextJson(control)).toEqual({ type: 'sync', connectionIds: [] });

    const client = await ws.open(buildWsRoute(relay.wsUrl, host.params('client')));
    const { connectionId } = await ws.nextJson(control);
    const data = await ws.open(buildWsRoute(relay.wsUrl, host.params('host-data', connectionId)));
    client.send('hello-combined');
    expect((await ws.nextMessage(data))[0].toString('utf8')).toBe('hello-combined');

    // Push routes work concurrently on the same port
    const token = hexToken('combined-push-token');
    expect(await httpRequest(relay.httpBaseUrl, '/v1/push/register-token', {
      method: 'POST',
      body: buildRegisterBody(host, token),
    })).toMatchObject({ status: 200, json: { ok: true } });

    expect(await httpRequest(relay.httpBaseUrl, '/v1/push/send', {
      method: 'POST',
      body: buildSendBody(host, [token], { title: 'Combined Push' }),
    })).toMatchObject({
      status: 200,
      json: { results: [{ token, ok: true }] },
    });
    expect(mockApns.requests).toHaveLength(1);
    expect(mockApns.requests[0].token).toBe(token);
    expect(verifyApnsJwt(mockApns.requests[0].headers.authorization, apnsKey.publicKey).valid).toBe(true);
  });
});
