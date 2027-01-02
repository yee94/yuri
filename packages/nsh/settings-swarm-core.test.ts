import { describe, expect, it, vi } from 'vitest';
import { settingsSearchItems } from './settings-search-core';
import {
  buildSwarmProviderSecretEntries,
  classifySwarmLoginError,
  classifySwarmSyncTriggerFeedback,
  createSwarmSettingsController,
  deriveSwarmSyncDisplay,
  diffSharedConfigPatch,
  formatSwarmBytes,
  formatSwarmLoginLink,
  formatSwarmLoginRemaining,
  isSwarmLoginTicketExpired,
  isSwarmMirrorJoining,
  mergeSwarmTrafficSnapshots,
  nativeTrafficEntries,
  parseJsoncObject,
  parseSwarmConfigProviders,
  parseSwarmConfigSecrets,
  parseSwarmConfigSnapshot,
  parseSwarmLoginLink,
  parseSwarmPendingRequests,
  parseSwarmServices,
  parseSwarmStatus,
  parseSwarmSyncStatus,
  parseSwarmTraffic,
  readTrafficSample,
  trafficRate,
  transferSpeed,
  sanitizeSwarmLoginErrorMessage,
  shortSwarmIssuerFingerprint,
  SWARM_AUTHORIZABLE_SERVICES,
  swarmDeviceIcon,
  swarmTabForTarget,
  type SwarmRequest,
} from './settings-swarm-core';

it('uses platform and model hints consistently for device, approval and update rows', () => {
  expect(swarmDeviceIcon('MacBook Air', 'darwin')).toBe('macbook');
  expect(swarmDeviceIcon('Mac Studio')).toBe('device-studio');
  expect(swarmDeviceIcon('Mac-mini-373.local')).toBe('device-mini');
  expect(swarmDeviceIcon('iPad mini', 'ios')).toBe('device-tablet');
  expect(swarmDeviceIcon('Yuri iOS')).toBe('smartphone');
  expect(swarmDeviceIcon('Mac Studio', 'android')).toBe('device-android');
  expect(swarmDeviceIcon('ubuntu-22')).toBe('device-linux');
  expect(swarmDeviceIcon('Office', 'win32')).toBe('device-windows');
  expect(swarmDeviceIcon('iMac')).toBe('device-desktop');
  expect(swarmDeviceIcon()).toBe('server');
});

function httpError(status: number, message = `HTTP ${status}`) {
  return Object.assign(new Error(message), { status });
}

describe('settings-swarm-core real YN / YQ / permissions parsers and helpers', () => {
  it('YR10 keeps known diagnostic codes in their own field and discards unknown labels before rendering', () => {
    const parsed = parseSwarmTraffic({
      timeline: ['dependency', 'upstream_ack', 'private_wait', 'constructor', 'high'].map(waitReason =>
        ({ run: 1, work: 1, state: 'waiting', elapsedMs: 0, scopeClass: 'body', waitReason })),
      entries: [{ callId: 's', operation: 'folio', routes: [
        { segment: 1, reason: 'over_quota', decision: 'rejected', confidence: 'low' },
        { segment: 2, reason: 'private_reason', decision: 'private_value', confidence: '__proto__' },
        { segment: 3, reason: 'high', decision: 'paused', confidence: 'policy_denied' },
      ] }],
    });
    expect(parsed.timeline?.map(step => step.waitReason)).toEqual(['dependency', 'upstream_ack', undefined, undefined, undefined]);
    expect(parsed.entries[0]?.routes?.map(row => [row.reason, row.decision, row.confidence])).toEqual([
      ['over_quota', 'rejected', 'low'], [undefined, undefined, undefined], [undefined, undefined, undefined],
    ]);
  });
  it('parses real /api/yuri/swarm/status with membershipEpoch, workspaceReady, and 11 services including usage/config/knowledge without dropping unknown saved services', () => {
    const parsed = parseSwarmStatus({
      available: true,
      directoryUrl: 'https://directory.example.test?key=private',
      relayUrl: 'wss://relay.example.test/stream?token=private',
      connected: true,
      workspaceReady: true,
      accountState: 'active',
      membershipEpoch: 3,
      pendingCount: 1,
      self: {
        issuerId: 'issuer-1',
        accountId: 'acct-1',
        networkId: 'net-1',
        appId: 'yuri',
        deviceId: 'dev-mac',
        instanceId: 'inst-mac',
      },
      devices: [
        {
          deviceId: 'dev-mac',
          name: 'MacBook Pro',
          online: true,
          services: ['catalog', 'session', 'provider', 'usage'],
          access: 'full',
          allowedServices: ['catalog', 'folio', 'usage', 'config', 'knowledge', 'future-service'],
          policyRevision: 4,
        },
      ],
    });

    expect(parsed.available).toBe(true);
    expect(parsed.directoryUrl).toBe('https://directory.example.test');
    expect(parsed).not.toHaveProperty('relayUrl');
    expect(parseSwarmStatus({ relayUrl: 'wss://user:password@relay.example.test' })).not.toHaveProperty('relayUrl');
    expect(parsed.connected).toBe(true);
    expect(parsed.workspaceReady).toBe(true);
    expect(parsed.accountState).toBe('active');
    expect(parsed.membershipEpoch).toBe(3);
    expect(parsed.self?.deviceId).toBe('dev-mac');
    expect(parsed.devices[0]).toMatchObject({
      access: 'full',
    });
    expect(SWARM_AUTHORIZABLE_SERVICES).toEqual([
      'catalog',
      'folio',
      'session',
      'workspace',
      'plugin',
      'provider',
      'worker',
      'desktop',
      'clipboard',
      'usage',
      'config',
      'knowledge',
      'node-update',
    ]);

  });

  it('parses GET /api/yuri/swarm/account/pending requests', () => {
    const pending = parseSwarmPendingRequests({
      requests: [
        {
          requestId: 'req-123',
          appId: 'yuri',
          networkId: 'net-1',
          deviceIdentity: 'dev-b',
          displayName: 'Linux Box',
          expiresAt: 1900000000000,
        },
      ],
    });
    expect(pending).toEqual([
      {
        requestId: 'req-123',
        appId: 'yuri',
        networkId: 'net-1',
        deviceIdentity: 'dev-b',
        displayName: 'Linux Box',
        expiresAt: 1900000000000,
      },
    ]);
  });

  it('parses YQ ConfigSnapshot and computes exact section-level diff for POST /api/yuri/swarm/config/patch', () => {
    const snapshot = parseSwarmConfigSnapshot({
      desiredRevision: 'rev:a=1',
      appliedRevision: 'rev:a=1',
      config: {
        version: 1,
        providers: {
          work: { baseURL: 'http://127.0.0.1:3425', enabled: true },
          old: { baseURL: 'http://127.0.0.1:9999', enabled: true },
        },
        plugins: {},
        agents: {},
        skills: {},
        commands: {},
        mcp: {},
        preferences: { theme: 'dark', obsolete: true },
      },
      localBindings: {},
      conflicts: [],
      status: {
        desiredRevision: 'rev:a=1',
        appliedRevision: 'rev:a=1',
        state: 'synced',
        servingInstances: ['inst-mac'],
        pendingRebuild: false,
        conflicts: [],
        items: [],
      },
    });
    expect(snapshot.state).toBe('synced');
    expect(snapshot.servingInstances).toEqual(['inst-mac']);

    const edited = parseJsoncObject(`{
      // updated providers
      "version": 1,
      "providers": {
        "work": { "baseURL": "http://127.0.0.1:3425", "enabled": false },
        "added": { "baseURL": "https://api.example.com", "enabled": true }
      },
      "plugins": {},
      "agents": {},
      "skills": {},
      "commands": {},
      "mcp": {},
      "preferences": { "theme": "light" }
    }`);
    expect(edited).not.toBeNull();
    const diff = diffSharedConfigPatch(snapshot.document, edited!);
    expect(diff).toEqual({
      providers: {
        work: { baseURL: 'http://127.0.0.1:3425', enabled: false },
        added: { baseURL: 'https://api.example.com', enabled: true },
        old: null,
      },
      preferences: { theme: 'light', obsolete: null },
    });
  });

  it('parses provider traffic records and helper formatting', () => {
    const traffic = parseSwarmTraffic({
      records: [
        {
          callId: 'c1',
          providerId: 'work',
          sourceInstanceId: 'inst-a',
          targetInstanceId: 'inst-b',
          transport: 'direct',
          outcome: 'succeeded',
          selectionReason: 'local_unhealthy_direct_selected',
          bytesSent: 512,
          bytesReceived: 2048,
          firstByteMs: 88,
          durationMs: 240,
        },
      ],
    });
    expect(traffic.entries).toHaveLength(1);
    expect(traffic.entries[0]).toMatchObject({
      callId: 'c1',
      operation: 'provider:work',
      sourceDevice: 'inst-a',
      targetDevice: 'inst-b',
      transport: 'direct',
      status: 'completed',
      reason: 'local_unhealthy_direct_selected',
      firstByteMs: 88,
    });
    expect(traffic.summary).toEqual({
      activeStreams: 0,
      bytesSent: 512,
      bytesReceived: 2048,
    });

    // Merging authoritative /api/yuri/swarm/traffic with /api/yuri/swarm/provider/traffic preserves both
    const monitorTraffic = parseSwarmTraffic({
      summary: { activeStreams: 2, bytesSent: 4096, bytesReceived: 8192, retransmits: 1 },
      entries: [
        {
          callId: 'c1',
          operation: 'provider.open',
          sourceDevice: 'Mac',
          targetDevice: 'Linux',
          transport: 'direct',
          status: 'completed',
          bytesSent: 512,
          bytesReceived: 2048,
        },
        {
          callId: 'sync-1',
          operation: 'folio.sync',
          sourceDevice: 'Mac',
          targetDevice: 'Linux',
          transport: 'relay',
          status: 'completed',
          bytesSent: 128,
          bytesReceived: 256,
        },
      ],
    });
    const merged = mergeSwarmTrafficSnapshots(monitorTraffic, traffic)!;
    expect(merged.summary).toEqual({ activeStreams: 2, bytesSent: 4096, bytesReceived: 8192, retransmits: 1 });
    expect(merged.entries).toHaveLength(2);
    expect(merged.entries[0]).toMatchObject({
      callId: 'c1',
      operation: 'provider.open',
      reason: 'local_unhealthy_direct_selected',
      firstByteMs: 88,
      durationMs: 240,
      detail: { providerId: 'work', selectionReason: 'local_unhealthy_direct_selected' },
    });
    expect(merged.entries[1]?.callId).toBe('sync-1');

    expect(parseSwarmServices({ services: [] })).toEqual([]);
    expect(parseSwarmSyncStatus({ state: 'idle', hosted: { enabled: false }, allowRelayTransit: true, scopes: [] }).state).toBe('idle');
    expect(formatSwarmBytes(2048)).toBe('2.0 KB');
    expect(transferSpeed({ ...merged.entries[0]!, bytesSent: 1024, bytesReceived: 2048, durationMs: 320 })).toBe('9.4 KB/s');
    expect(transferSpeed({ ...merged.entries[0]!, durationMs: 0 })).toBe('—');
  });

  it('measures both directions over actual sample time, skipping invalid counters, resets and suspension', () => {
    const a = { at: 1000, epoch: 'a', sent: 1, received: 3, active: 1 };
    const b = { ...a, at: 2500, sent: 3073, received: 1539 };
    expect(readTrafficSample({ ...a, sent: -1 })).toBeNull();
    expect(readTrafficSample({ summary: a })).toBeNull();
    expect(trafficRate(readTrafficSample(a), b)).toEqual({ up: 2048, down: 1024 });
    expect(trafficRate(null, b)).toBeNull();
    for (const patch of [{ epoch: 'b' }, { sent: 0 }, { at: 1000 }, { at: 12000 }]) {
      expect(trafficRate(a, { ...b, ...patch })).toBeNull();
    }
    expect(swarmTabForTarget('swarm.config')).toBe('config');
  });
});

describe('createSwarmSettingsController real YN / YQ / permissions flows', () => {
  it('YR10 copies only portable fields from gateway and native-only traffic, with no implicit upload', async () => {
    const entries = nativeTrafficEntries({ events: [{ service: 'private-label', atMs: 900, durationMs: 30,
      path: 'lan', reason: 'http_200', appBytesRx: 80, peerAlias: 'private-alias' }] });
    const calls: string[] = [];
    const controller = createSwarmSettingsController({ current: () => true, request: async path => {
      calls.push(path);
      return { schema: 'yuri.swarm.diagnostics/1', entries: entries.map(entry => ({ ...entry, targetDevice: 'private-target',
        routes: [{ segment: 1, transport: 'direct', attempt: 1, rttMs: 22, reason: 'private', secret: 'private', confidence: 'no_exit' },
          { segment: 2, transport: 'relay', decision: 'rejected', reason: 'over_quota', confidence: 'medium' }] })),
        timeline: [{ run: 1, work: 1, scopeClass: 'body', state: 'waiting', elapsedMs: 2, vector: { private: 5 } }] };
    } });
    let clipboard = '';
    const write = async (text: string) => { clipboard = text; };
    await controller.copyDiagnostics(write);
    expect(clipboard).not.toMatch(/private|vector|targetDevice|callId|startedAt/);
    expect(JSON.parse(clipboard).entries[0].routes[0]).toMatchObject({ attempt: 1, rttMs: 22 });
    expect(clipboard).not.toContain('no_exit');
    expect(JSON.parse(clipboard).entries[0].routes[1]).toMatchObject({ decision: 'rejected', reason: 'over_quota', confidence: 'medium' });
    await controller.refreshTraffic();
    calls.length = 0;
    await controller.copyDiagnostics(write, true);
    expect(calls).toEqual([]);
    expect(JSON.parse(clipboard).entries[0]).toMatchObject({ bytesReceived: 80, transport: 'direct' });
  });
  it('YR10 clears revoked traffic and refuses stale or legacy exports before writing the clipboard', async () => {
    const write = vi.fn(async (_text: string) => {});
    let revoked = false, slow = false;
    let release!: () => void;
    const controller = createSwarmSettingsController({ current: () => true, request: async path => {
      if (slow) {
        await new Promise<void>(resolve => { release = resolve; });
        return { schema: 'yuri.swarm.diagnostics/1', timeline: [], entries: [] };
      }
      if (revoked && !path.includes('provider')) throw httpError(403);
      return { entries: [{ callId: 'owner-only', operation: 'folio.stream' }] };
    } });
    await controller.refreshTraffic();
    expect(controller.state().traffic?.entries[0]?.callId).toBe('owner-only');
    await expect(controller.copyDiagnostics(write)).rejects.toThrow('diagnostics_unavailable');
    revoked = true;
    await controller.refreshTraffic(true);
    expect(controller.state().traffic).toBeNull();
    slow = true;
    const exporting = controller.copyDiagnostics(write);
    controller.replaceLane(null);
    release();
    await exporting.catch(() => {});
    expect(write).not.toHaveBeenCalled();
  });
  it('YR12 opens the diagnostic panel 32 times with only existing local history reads and no additional timer', async () => {
    const calls: string[] = [];
    const controller = createSwarmSettingsController({ current: () => true, request: async path => {
      calls.push(path);
      if (path.endsWith('/status')) return { available: true, connected: true, devices: [{ deviceId: 'd', name: 'Office', services: ['folio'] }] };
      if (path.endsWith('/provider/traffic')) return { records: [{ requestId: 'p', providerId: 'work' }] };
      return { entries: [{ callId: 'a', operation: 'folio.stream', targetDevice: 'd', routes: [
        { segment: 1, attempt: 1, transport: 'relay', relayCount: 2, candidateCount: 3, confidence: 'stale', decision: 'retained', rttMs: 5 },
      ] }], timeline: [{ run: 1, work: 1, attempt: 2, elapsedMs: 42, scopeClass: 'body', state: 'waiting', sourceChanged: true, gaps: 3, waitReason: 'storage' }] };
    } });
    await controller.refreshAll();
    calls.length = 0;
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 32; i++) await controller.refreshSection('services');
      expect(vi.getTimerCount()).toBe(0);
      expect([...new Set(calls)]).toEqual(['/api/yuri/swarm/traffic?local=1', '/api/yuri/swarm/provider/traffic']);
      expect(calls).toHaveLength(64);
      expect(controller.state().traffic).toMatchObject({
        entries: [{ targetDevice: 'Office', routes: [{ segment: 1, relayCount: 2, confidence: 'stale', rttMs: 5 }] }, { callId: 'p' }],
        timeline: [{ attempt: 2, gaps: 3, waitReason: 'storage', sourceChanged: true }],
      });
    } finally { vi.useRealTimers(); controller.dispose(); }
  });
  it('retains failed traffic sources and ignores older responses after a newer refresh', async () => {
    let round = 0;
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    const controller = createSwarmSettingsController({ current: () => true, request: async path => {
      const id = round;
      if (id === 1) await delayed;
      if (path.endsWith('/provider/traffic')) {
        if (id === 2) throw new Error('offline');
        return { records: [{ requestId: `p${id}`, providerId: 'model' }] };
      }
      return { entries: [{ callId: `m${id}`, operation: 'catalog' }] };
    } });
    await controller.refreshTraffic();
    round++;
    const older = controller.refreshTraffic(true);
    round++;
    await controller.refreshTraffic();
    release();
    await older;
    expect(controller.state().trafficPhase).toBe('error');
    expect(controller.state().traffic?.entries.map(e => e.callId).sort()).toEqual(['m2', 'p0']);
  });
  it('captures one-time accountRecoveryKey on register and keeps pending joinRequestId until claimDecision activates', async () => {
    const calls: Array<{ path: string; method: string; body?: unknown }> = [];
    let accountState: 'signed_out' | 'pending' | 'active' = 'signed_out';
    let epoch = 0;

    const request: SwarmRequest = vi.fn(async (path: string, method = 'GET', body?: unknown) => {
      calls.push({ path, method, body });
      if (path === '/api/yuri/swarm/account/register' && method === 'POST') {
        accountState = 'active';
        epoch = 1;
        return {
          state: 'active',
          self: { issuerId: 'iss', accountId: 'alice', networkId: 'net-a', appId: 'yuri', deviceId: 'dev-a', instanceId: 'inst-a' },
          membershipEpoch: 1,
          networkId: 'net-a',
          accountRecoveryKey: 'rk_once_secret_123',
        };
      }
      if (path === '/api/yuri/swarm/account/signOut' && method === 'POST') {
        accountState = 'signed_out';
        return { signedOut: true };
      }
      if (path === '/api/yuri/swarm/account/signIn' && method === 'POST') {
        accountState = 'pending';
        return {
          state: 'pending',
          joinRequest: {
            requestId: 'jr-99',
            appId: 'yuri',
            networkId: 'net-a',
            deviceIdentity: 'dev-b',
            displayName: 'B',
            expiresAt: 1900000000000,
          },
        };
      }
      if (path === '/api/yuri/swarm/account/claimDecision' && method === 'POST') {
        accountState = 'active';
        epoch = 2;
        return {
          state: 'active',
          self: { issuerId: 'iss', accountId: 'alice', networkId: 'net-a', appId: 'yuri', deviceId: 'dev-b', instanceId: 'inst-b' },
          membershipEpoch: 2,
        };
      }
      if (path === '/api/yuri/swarm/account/recover' && method === 'POST') {
        accountState = 'active';
        epoch = 3;
        return {
          state: 'active',
          self: { issuerId: 'iss', accountId: 'alice', networkId: 'net-a', appId: 'yuri', deviceId: 'dev-a', instanceId: 'inst-a' },
          membershipEpoch: 3,
        };
      }
      if (path === '/api/yuri/swarm/account/pending' && method === 'GET') {
        return {
          requests: [
            { requestId: 'jr-100', appId: 'yuri', networkId: 'net-a', deviceIdentity: 'dev-c', displayName: 'C', expiresAt: 1900000000000 },
          ],
        };
      }
      if (path === '/api/yuri/swarm/account/approve' && method === 'POST') {
        epoch += 1;
        return { requestId: 'jr-100', decision: 'approved', membershipEpoch: epoch };
      }
      if (path === '/api/yuri/swarm/account/reject' && method === 'POST') {
        return { requestId: 'jr-101', decision: 'rejected', membershipEpoch: epoch };
      }
      if (path === '/api/yuri/swarm/account/revoke' && method === 'POST') {
        epoch += 1;
        return { revokedDeviceId: 'dev-old', membershipEpoch: epoch };
      }
      if (path === '/api/yuri/swarm/status' && method === 'GET') {
        return {
          available: true,
          connected: accountState === 'active',
          workspaceReady: accountState === 'active',
          accountState,
          membershipEpoch: epoch,
          ...(accountState === 'active'
            ? {
                self: { issuerId: 'iss', accountId: 'alice', networkId: 'net-a', appId: 'yuri', deviceId: 'dev-a', instanceId: 'inst-a' },
                devices: [{ deviceId: 'dev-a', name: 'A', online: true, services: ['catalog'], access: 'off', allowedServices: [], policyRevision: 0 }],
              }
            : { devices: [] }),
        };
      }
      throw httpError(404);
    });

    const controller = createSwarmSettingsController({ request, current: () => true });

    // Register requires accountId and exposes one-time recovery key
    await expect(controller.register({ accountId: '  ' })).rejects.toThrow('ACCOUNT_ID_REQUIRED');
    const reg = await controller.register({ accountId: 'alice', displayName: 'Mac A' });
    expect(reg.accountRecoveryKey).toBe('rk_once_secret_123');
    expect(controller.state().recoveryCredentials).toEqual({
      accountId: 'alice',
      networkId: 'net-a',
      accountRecoveryKey: 'rk_once_secret_123',
      membershipEpoch: 1,
    });
    expect(controller.state().pendingRequests).toHaveLength(1);

    // Approve / Reject / Revoke send joinRequestId / targetDeviceId + expectedEpoch
    await controller.approveJoinRequest('jr-100');
    await controller.rejectJoinRequest('jr-101');
    await controller.revokeDevice('dev-old');
    expect(calls.find(c => c.path === '/api/yuri/swarm/account/approve')?.body).toEqual({
      joinRequestId: 'jr-100',
      expectedEpoch: 1,
    });
    expect(calls.find(c => c.path === '/api/yuri/swarm/account/reject')?.body).toEqual({
      joinRequestId: 'jr-101',
      expectedEpoch: 2,
    });
    expect(calls.find(c => c.path === '/api/yuri/swarm/account/revoke')?.body).toEqual({
      targetDeviceId: 'dev-old',
      expectedEpoch: 2,
    });

    controller.acknowledgeRecoveryCredentials();
    expect(controller.state().recoveryCredentials).toBeNull();

    // Sign out then sign in on a new device -> keeps pending joinRequestId -> claimDecision activates
    await controller.signOut(true);
    await expect(controller.signIn({ accountId: 'alice', networkId: '' })).rejects.toThrow('NETWORK_ID_REQUIRED');
    const signed = await controller.signIn({ accountId: 'alice', networkId: 'net-a', displayName: 'B' });
    expect(signed.state).toBe('pending');
    expect(controller.state().pendingJoinRequest?.requestId).toBe('jr-99');

    const claimed = await controller.claimDecision();
    expect(claimed.state).toBe('active');
    expect(controller.state().pendingJoinRequest).toBeNull();
    expect(calls.find(c => c.path === '/api/yuri/swarm/account/claimDecision')?.body).toEqual({
      joinRequestId: 'jr-99',
    });

    // Recover requires accountId, networkId, accountRecoveryKey, expectedEpoch
    await expect(
      controller.recover({ accountId: 'alice', networkId: 'net-a', accountRecoveryKey: '', expectedEpoch: 2 }),
    ).rejects.toThrow('RECOVERY_KEY_REQUIRED');
    await controller.recover({
      accountId: 'alice',
      networkId: 'net-a',
      accountRecoveryKey: 'rk_once_secret_123',
      expectedEpoch: 2,
      displayName: 'Recovered Mac',
    });
    expect(calls.find(c => c.path === '/api/yuri/swarm/account/recover')?.body).toEqual({
      accountId: 'alice',
      networkId: 'net-a',
      accountRecoveryKey: 'rk_once_secret_123',
      expectedEpoch: 2,
      displayName: 'Recovered Mac',
    });
  });

  it('uses real YQ /api/yuri/swarm/config routes, sync/trigger fallback, and updates only the local host access', async () => {
    const calls: Array<{ path: string; method: string; body?: unknown }> = [];
    let storedAccess = 'read-only';

    const request: SwarmRequest = vi.fn(async (path: string, method = 'GET', body?: unknown) => {
      calls.push({ path, method, body });
      if (path === '/api/yuri/swarm/status') {
        return {
          available: true,
          connected: true,
          workspaceReady: true,
          membershipEpoch: 2,
          self: { issuerId: 'iss', accountId: 'alice', networkId: 'net-a', appId: 'yuri', deviceId: 'dev-1', instanceId: 'inst-1' },
          devices: [
            {
              deviceId: 'dev-1',
              name: 'Desk',
              online: true,
              services: ['folio', 'usage', 'config'],
              access: storedAccess,
            },
          ],
        };
      }
      if (path === '/api/yuri/swarm/account/pending') return { requests: [] };
      if (path === '/api/hosts/self/metadata' && method === 'PATCH') {
        storedAccess = (body as { agentAccess: string }).agentAccess;
        return { hostId: 'self', annotations: { agentAccess: storedAccess } };
      }
      if (path === '/api/yuri/swarm/sync/trigger' && method === 'POST') {
        return { state: 'synced', peersAttempted: 1, peersSucceeded: 1, peersSkippedUnauthorized: 0, pushedOps: 2, pulledOps: 1, gaps: 0 };
      }
      if (path === '/api/yuri/swarm/config' && method === 'GET') {
        return {
          desiredRevision: 'rev:a=1',
          appliedRevision: 'rev:a=1',
          config: {
            version: 1,
            providers: { work: { baseURL: 'http://127.0.0.1:3425', enabled: true } },
            plugins: {},
            agents: {},
            skills: {},
            commands: {},
            mcp: {},
            preferences: {},
          },
          localBindings: {},
          conflicts: [],
          status: {
            desiredRevision: 'rev:a=1',
            appliedRevision: 'rev:a=1',
            state: 'synced',
            servingInstances: ['inst-1'],
            pendingRebuild: false,
            conflicts: [],
            items: [],
          },
        };
      }
      if (path === '/api/yuri/swarm/config/patch' && method === 'POST') {
        return {
          ok: true,
          revision: 'rev:a=2',
          appliedRevision: 'rev:a=2',
          deduplicated: false,
          conflicts: [],
          status: {
            desiredRevision: 'rev:a=2',
            appliedRevision: 'rev:a=2',
            state: 'synced',
            servingInstances: ['inst-1'],
            pendingRebuild: false,
            conflicts: [],
            items: [],
          },
        };
      }
      if (path === '/api/yuri/swarm/config/file/reconcile' && method === 'POST') {
        return { ok: true, changed: false, revision: 'rev:a=2', pendingRebuild: false };
      }
      if (path === '/api/yuri/swarm/config/native-import/preview' && method === 'GET') {
        return {
          readonly: true,
          sourceFiles: ['~/.config/opencode/opencode.jsonc'],
          items: [
            {
              id: 'native:provider:work',
              kind: 'provider',
              sourcePath: '~/.config/opencode/opencode.jsonc',
              value: { baseURL: 'http://127.0.0.1:3425' },
              strippedSecretFields: ['apiKey'],
              warnings: [],
            },
          ],
        };
      }
      if (path === '/api/yuri/swarm/config/native-import/apply' && method === 'POST') {
        return {
          ok: true,
          revision: 'rev:a=3',
          appliedRevision: 'rev:a=3',
          deduplicated: false,
          conflicts: [],
          status: {
            desiredRevision: 'rev:a=3',
            appliedRevision: 'rev:a=3',
            state: 'synced',
            servingInstances: ['inst-1'],
            pendingRebuild: false,
            conflicts: [],
            items: [],
          },
        };
      }
      throw httpError(404);
    });

    const controller = createSwarmSettingsController({ request, current: () => true });
    await controller.refreshAll();

    // Derived services from real status.devices when /services returns 404
    expect(calls.map(c => c.path)).toEqual(['/api/yuri/swarm/status', '/api/yuri/swarm/account/pending']);
    await controller.refreshSection('services');
    expect(calls.some(c => c.path.includes('/config'))).toBe(false);
    expect(controller.state().servicesPhase).toBe('ready');
    expect(controller.state().services.map(s => s.service)).toEqual(['folio', 'usage', 'config']);

    await controller.updateLocalAccess('delegate');
    expect(calls.find(c => c.path === '/api/hosts/self/metadata')?.body).toEqual({ agentAccess: 'delegate' });
    expect(controller.state().status!.devices[0]!.access).toBe('delegate');
    expect(calls.some(c => c.path.endsWith('/permissions'))).toBe(false);

    // Trigger sync even when /sync/status returns 404
    const syncRes = await controller.triggerSync();
    expect(syncRes).toMatchObject({ state: 'synced', peersAttempted: 1, peersSucceeded: 1, pushedOps: 2, pulledOps: 1 });
    expect(controller.state().lastSyncTrigger).toMatchObject({ state: 'synced', pushedOps: 2 });

    // Save edited yuri.jsonc -> POST /api/yuri/swarm/config/patch with exact changes
    await controller.refreshSection('config');
    await controller.saveConfig(`{
      "version": 1,
      "providers": { "work": { "baseURL": "http://127.0.0.1:4000", "enabled": true } },
      "plugins": {},
      "agents": {},
      "skills": {},
      "commands": {},
      "mcp": {},
      "preferences": {}
    }`);
    const patchCall = calls.find(c => c.path === '/api/yuri/swarm/config/patch');
    expect(patchCall?.method).toBe('POST');
    expect(patchCall?.body).toMatchObject({
      scope: 'shared',
      baseRevision: 'rev:a=1',
      source: 'ui',
      changes: {
        providers: { work: { baseURL: 'http://127.0.0.1:4000', enabled: true } },
      },
    });

    await controller.reconcileConfigFile();
    expect(calls.some(c => c.path === '/api/yuri/swarm/config/file/reconcile' && c.method === 'POST')).toBe(true);

    await controller.loadImportPreview();
    expect(controller.state().importPreview?.items[0]).toMatchObject({
      id: 'native:provider:work',
      category: 'provider',
      stripsCredentials: true,
    });
    await controller.applyImport(['native:provider:work']);
    expect(calls.find(c => c.path === '/api/yuri/swarm/config/native-import/apply')?.method).toBe('POST');
  });

  it('manages Provider secrets and per-device grants via /config/providers, /config/secrets, and /config/secrets/grants without exposing plaintext', async () => {
    const calls: Array<{ path: string; method: string; body?: unknown }> = [];
    let storedSecret = false;
    let grantedDevices: string[] = [];

    const request: SwarmRequest = vi.fn(async (path: string, method = 'GET', body?: unknown) => {
      calls.push({ path, method, body });
      if (path === '/api/yuri/swarm/config/providers' && method === 'GET') {
        return {
          providers: [
            {
              providerId: 'work',
              baseURL: 'http://127.0.0.1:3425',
              secretRef: 'provider/work',
              credentialVersion: storedSecret ? 1 : 0,
              bindingRevision: 'rev-1',
              bindingHash: 'hash-work-1',
              enabled: true,
              suspended: false,
              localAuthorized: storedSecret,
            },
          ],
        };
      }
      if (path === '/api/yuri/swarm/config/secrets' && method === 'GET') {
        return {
          secrets: storedSecret
            ? [
                {
                  secretRef: 'provider/work',
                  purpose: 'provider',
                  credentialVersion: 1,
                  hasLocalValue: true,
                  authorizedDevices: [...grantedDevices],
                  bindingHash: 'hash-work-1',
                },
              ]
            : [],
        };
      }
      if (path === '/api/yuri/swarm/config/secrets' && method === 'POST') {
        storedSecret = true;
        return {
          secretRef: 'provider/work',
          purpose: 'provider',
          credentialVersion: 1,
          hasLocalValue: true,
          authorizedDevices: [],
          bindingHash: 'hash-work-1',
        };
      }
      if (path === '/api/yuri/swarm/config/secrets/grants' && method === 'POST') {
        const payload = body as { secretRef: string; deviceId: string; action?: string };
        if (payload.action === 'revoke') {
          grantedDevices = grantedDevices.filter(d => d !== payload.deviceId);
          return { revoked: true };
        }
        if (!grantedDevices.includes(payload.deviceId)) grantedDevices.push(payload.deviceId);
        return { grant: { secretRef: payload.secretRef, deviceId: payload.deviceId, revoked: false } };
      }
      if (path === '/api/yuri/swarm/config' && method === 'GET') {
        return {
          desiredRevision: 'rev-1',
          appliedRevision: 'rev-1',
          config: { version: 1, providers: { work: { baseURL: 'http://127.0.0.1:3425', apiKey: { secretRef: 'provider/work' } } } },
          status: { state: 'synced', servingInstances: [], pendingRebuild: false, conflicts: [], items: [] },
        };
      }
      throw httpError(404);
    });

    const controller = createSwarmSettingsController({ request, current: () => true });
    await controller.refreshConfig();

    const before = buildSwarmProviderSecretEntries(controller.state().configProviders, controller.state().configSecrets);
    expect(before).toEqual([
      {
        secretRef: 'provider/work',
        providerIds: ['work'],
        baseURL: 'http://127.0.0.1:3425',
        bindingHash: 'hash-work-1',
        credentialVersion: 0,
        hasLocalValue: false,
        authorizedDevices: [],
      },
    ]);

    await controller.putConfigSecret({ secretRef: 'provider/work', value: 'write-only-token', providerId: 'work' });
    await controller.setSecretDeviceGrant({ secretRef: 'provider/work', deviceId: 'dev-b', granted: true, bindingHash: 'hash-work-1' });
    expect(calls.find(c => c.path === '/api/yuri/swarm/config/secrets/grants')?.body).toEqual({
      secretRef: 'provider/work',
      deviceId: 'dev-b',
      bindingHash: 'hash-work-1',
    });
    expect(controller.state().configSecrets[0]?.authorizedDevices).toEqual(['dev-b']);

    await controller.setSecretDeviceGrant({ secretRef: 'provider/work', deviceId: 'dev-b', granted: false });
    expect(calls.filter(c => c.path === '/api/yuri/swarm/config/secrets/grants')[1]?.body).toEqual({
      secretRef: 'provider/work',
      deviceId: 'dev-b',
      action: 'revoke',
    });
    expect(controller.state().configSecrets[0]?.authorizedDevices).toEqual([]);

    expect(parseSwarmConfigProviders({ providers: [] })).toEqual([]);
    expect(parseSwarmConfigSecrets({ secrets: [] })).toEqual([]);
  });

  it('preserves pending approvals on transient failure and drops late private data on sign out', async () => {
    let connected = true;
    let fail = false;
    let resolveConfig!: (value: unknown) => void;
    const request: SwarmRequest = async path => {
      if (path.endsWith('/signOut')) { connected = false; return {}; }
      if (path.endsWith('/status')) return { connected, self: connected ? { accountId: 'a' } : undefined };
      if (path.endsWith('/pending')) {
        if (fail) throw httpError(503);
        return { requests: [{ requestId: 'join', deviceIdentity: 'b' }] };
      }
      if (path.endsWith('/config')) return new Promise(resolve => { resolveConfig = resolve; });
      throw httpError(404);
    };
    const controller = createSwarmSettingsController({ request, current: () => true });
    await controller.refreshStatus();
    fail = true;
    await controller.refreshStatus();
    expect(controller.state().pendingRequests).toHaveLength(1);
    const pending = controller.refreshSection('config');
    await controller.signOut();
    resolveConfig({ config: { version: 1 }, status: { state: 'synced' } });
    await pending;
    expect(controller.state().pendingRequests).toHaveLength(0);
    expect(controller.state().config).toBeNull();
  });

  it('issues zero /api/yuri/swarm/migration/* requests and exposes no swarm migration anchor or controller surface', async () => {
    const requestedPaths: string[] = [];
    const request: SwarmRequest = vi.fn(async (path: string) => {
      requestedPaths.push(path);
      if (path === '/api/yuri/swarm/status') {
        return {
          available: true,
          connected: true,
          workspaceReady: true,
          membershipEpoch: 1,
          self: { issuerId: 'iss', accountId: 'alice', networkId: 'net-1', appId: 'yuri', deviceId: 'dev-1', instanceId: 'inst-1' },
          devices: [],
        };
      }
      if (path === '/api/yuri/swarm/account/pending') return { requests: [] };
      if (path === '/api/yuri/swarm/services') return { services: [] };
      if (path === '/api/yuri/swarm/traffic') return { entries: [] };
      if (path === '/api/yuri/swarm/provider/traffic') return { records: [] };
      if (path === '/api/yuri/swarm/sync/status') return { state: 'idle', scopes: [] };
      if (path === '/api/yuri/swarm/config') return { config: { version: 1 }, status: { state: 'synced' } };
      if (path === '/api/yuri/swarm/config/providers') return { providers: [] };
      if (path === '/api/yuri/swarm/config/secrets') return { secrets: [] };
      throw httpError(404);
    });

    const controller = createSwarmSettingsController({ request, current: () => true });
    await controller.refreshAll();

    expect(requestedPaths.filter(p => p.includes('/migration'))).toEqual([]);
    expect(swarmTabForTarget('swarm.migration')).toBeNull();
    expect(swarmTabForTarget('swarm.invite')).toBe('account');
    expect(swarmTabForTarget('swarm.login')).toBe('account');
    expect(settingsSearchItems.some(item => item.id === 'swarm.migration')).toBe(false);
    expect('refreshMigration' in controller).toBe(false);
    expect('migrationPhase' in controller.state()).toBe(false);
  });

  it('creates one-time login tickets, validates links strictly, blocks implicit switch when already signed in, and redacts raw tickets from errors', async () => {
    const issuerId = 'a'.repeat(64);
    const ticket = 'b'.repeat(64);
    const link = formatSwarmLoginLink({ issuerId, ticket });
    expect(link).toBe(`yuri://login?issuer=${issuerId}&ticket=${ticket}`);
    expect(parseSwarmLoginLink(`  ${link}  `)).toEqual({ issuerId, ticket });
    expect(parseSwarmLoginLink('yuri://connect?v=2&p=legacy')).toBeNull();
    expect(parseSwarmLoginLink(`yuri://login?issuer=${issuerId}&ticket=${'B'.repeat(64)}`)).toBeNull();
    expect(shortSwarmIssuerFingerprint(issuerId)).toBe(`${'a'.repeat(8)}…${'a'.repeat(8)}`);
    expect(isSwarmLoginTicketExpired({ expiresAt: 1000 }, 1000)).toBe(true);
    expect(isSwarmLoginTicketExpired({ expiresAt: 61_000 }, 1000)).toBe(false);
    expect(formatSwarmLoginRemaining(66_000, 1000)).toBe('1:05');

    expect(classifySwarmLoginError({ code: 'already_signed_in', status: 409 })).toBe('already_signed_in');
    expect(classifySwarmLoginError({ code: 'issuer_mismatch', status: 403 })).toBe('directory');
    expect(classifySwarmLoginError({ error: { code: 'invalid_profile' }, status: 400 })).toBe('directory');
    expect(classifySwarmLoginError({ code: 'ticket_expired', status: 410 })).toBe('linkExpired');
    expect(classifySwarmLoginError({ status: 400 })).toBe('invalid');
    expect(classifySwarmLoginError({ status: 503 })).toBe('unavailable');
    expect(sanitizeSwarmLoginErrorMessage(new Error(`Rejected ${link} (${ticket})`))).toBe('Rejected [redacted] ([redacted])');

    // Signed-in controller: creates ticket with exact {} body and refuses redeemLoginTicket BEFORE touching network
    const signedInCalls: Array<{ path: string; method: string; body?: unknown }> = [];
    const signedInReq: SwarmRequest = vi.fn(async (path: string, method = 'GET', body?: unknown) => {
      signedInCalls.push({ path, method, body });
      if (path === '/api/yuri/swarm/status') {
        return {
          available: true,
          connected: true,
          workspaceReady: true,
          accountState: 'active',
          membershipEpoch: 2,
          self: { issuerId, accountId: 'alice', networkId: 'net-1', appId: 'yuri', deviceId: 'dev-a', instanceId: 'inst-a' },
          devices: [],
        };
      }
      if (path === '/api/yuri/swarm/account/pending') return { requests: [] };
      if (path === '/api/yuri/swarm/account/createLoginTicket' && method === 'POST') {
        return { ticket, issuerId, expiresAt: Date.now() + 120_000 };
      }
      throw httpError(404);
    });
    const signedInCtrl = createSwarmSettingsController({ request: signedInReq, current: () => true });
    await signedInCtrl.refreshStatus();
    const created = await signedInCtrl.createLoginTicket();
    expect(created).toMatchObject({ ticket, issuerId });
    expect(signedInCtrl.state().loginTicket).toEqual(created);
    expect(signedInCalls.find(c => c.path === '/api/yuri/swarm/account/createLoginTicket')?.body).toEqual({});

    await expect(signedInCtrl.redeemLoginTicket({ issuerId, ticket })).rejects.toMatchObject({ code: 'already_signed_in' });
    expect(signedInCalls.some(c => c.path === '/api/yuri/swarm/account/redeemLoginTicket')).toBe(false);
    signedInCtrl.clearLoginTicket();
    expect(signedInCtrl.state().loginTicket).toBeNull();

    // Signed-out controller: redeems login ticket into pending join request (never directly active)
    const signedOutCalls: Array<{ path: string; method: string; body?: unknown }> = [];
    const signedOutReq: SwarmRequest = vi.fn(async (path: string, method = 'GET', body?: unknown) => {
      signedOutCalls.push({ path, method, body });
      if (path === '/api/yuri/swarm/status') {
        return { available: true, connected: false, workspaceReady: false, accountState: 'signed_out', membershipEpoch: 0, devices: [] };
      }
      if (path === '/api/yuri/swarm/account/redeemLoginTicket' && method === 'POST') {
        return {
          state: 'pending',
          accountId: 'alice',
          networkId: 'net-1',
          joinRequest: {
            requestId: 'jr-ticket-1',
            appId: 'yuri',
            networkId: 'net-1',
            deviceIdentity: 'dev-b',
            displayName: 'Laptop B',
            expiresAt: Date.now() + 120_000,
          },
        };
      }
      throw httpError(404);
    });
    const signedOutCtrl = createSwarmSettingsController({ request: signedOutReq, current: () => true });
    await signedOutCtrl.refreshStatus();
    const redeemed = await signedOutCtrl.redeemLoginTicket({ issuerId, ticket, displayName: 'Laptop B' });
    expect(redeemed).toMatchObject({ state: 'pending', accountId: 'alice', networkId: 'net-1' });
    expect(signedOutCtrl.state().pendingJoinRequest?.requestId).toBe('jr-ticket-1');
    expect(signedOutCalls.find(c => c.path === '/api/yuri/swarm/account/redeemLoginTicket')?.body).toEqual({
      ticket,
      issuerId,
      displayName: 'Laptop B',
    });
  });

  it('parses mirrorReady and pendingJoinRequestId with explicit-false semantics and never fakes sync success while keeping pause and error visible', async () => {
    const status = parseSwarmStatus({
      available: true,
      connected: true,
      workspaceReady: true,
      mirrorReady: false,
      accountState: 'active',
      membershipEpoch: 2,
      self: { issuerId: 'iss', accountId: 'alice', networkId: 'net-1', appId: 'yuri', deviceId: 'dev-self', instanceId: 'inst-self' },
      devices: [
        { deviceId: 'dev-self', name: 'MacBook', online: true, mirrorReady: false, services: ['folio'] },
        { deviceId: 'dev-studio', name: 'Studio', online: true, mirrorReady: true, services: ['catalog', 'folio'] },
        { deviceId: 'dev-phone', name: 'iPhone', online: true, services: [] },
      ],
    });
    expect(status.mirrorReady).toBe(false);
    expect(status.devices[0]?.mirrorReady).toBe(false);
    expect(status.devices[1]?.mirrorReady).toBe(true);
    expect(status.devices[2]).not.toHaveProperty('mirrorReady');

    expect(parseSwarmStatus({ connected: false, accountState: 'offline' }).accountState).toBe('offline');
    const legacyStatus = parseSwarmStatus({ available: true, connected: true, workspaceReady: true, devices: [] });
    expect(legacyStatus).not.toHaveProperty('mirrorReady');
    expect(isSwarmMirrorJoining(null, null, legacyStatus.mirrorReady)).toBe(false);

    const pendingStatus = parseSwarmStatus({
      available: true,
      connected: false,
      workspaceReady: false,
      accountState: 'pending',
      pendingJoinRequestId: 'jr-owner-42',
      devices: [],
    });
    expect(pendingStatus.pendingJoinRequestId).toBe('jr-owner-42');

    // Sync display priority: paused / offline / error stay visible even when mirrorReady === false
    const baseSync = parseSwarmSyncStatus({
      state: 'idle',
      paused: false,
      mirrorReady: false,
      hosted: { enabled: false, confirmed: false, hostedScopes: [] },
      allowRelayTransit: true,
      missingSources: [],
      scopes: [{ scope: 'catalog', state: 'synced' }],
    });
    expect(baseSync.mirrorReady).toBe(false);
    expect(deriveSwarmSyncDisplay(baseSync, null, false)).toEqual({
      labelKey: 'settings.swarm.sync.joining',
      descriptionKey: 'settings.swarm.sync.joinDescription',
      tone: 'warn',
    });

    expect(deriveSwarmSyncDisplay({ ...baseSync, missingSources: ['Studio'] }, null, false)).toEqual({
      labelKey: 'settings.swarm.sync.joining',
      descriptionKey: 'settings.swarm.sync.joinWaiting',
      tone: 'warn',
    });

    expect(deriveSwarmSyncDisplay({ ...baseSync, paused: true, state: 'paused' }, null, false)).toEqual({
      labelKey: 'settings.swarm.sync.state.paused',
      descriptionKey: 'settings.swarm.sync.joinDescription',
      tone: 'neutral',
    });

    expect(deriveSwarmSyncDisplay({ ...baseSync, state: 'offline' }, null, false)).toEqual({
      labelKey: 'settings.swarm.sync.state.offline',
      descriptionKey: 'settings.swarm.sync.joinWaiting',
      tone: 'warn',
    });

    expect(
      deriveSwarmSyncDisplay(
        { ...baseSync, scopes: [{ scope: 'config', state: 'error' }] },
        null,
        false,
      ),
    ).toEqual({
      labelKey: 'settings.swarm.sync.scope.error',
      descriptionKey: 'settings.swarm.sync.joinDescription',
      tone: 'warn',
    });

    // Only explicit false means joining; undefined preserves legacy Up to date behavior
    const legacySync = parseSwarmSyncStatus({
      state: 'idle',
      paused: false,
      hosted: { enabled: false, confirmed: false, hostedScopes: [] },
      allowRelayTransit: true,
      missingSources: [],
      scopes: [{ scope: 'catalog', state: 'synced' }],
    });
    expect(deriveSwarmSyncDisplay(legacySync, null, undefined)).toEqual({
      labelKey: 'settings.swarm.sync.state.idle',
      tone: 'online',
    });

    // Fallback (sync === null) and trigger feedback must NEVER report synced/Up to date when mirrorReady === false
    const fakeSyncedTrigger = {
      state: 'synced' as const,
      mirrorReady: false,
      peersAttempted: 1,
      peersSucceeded: 1,
      peersSkippedUnauthorized: 0,
      pushedOps: 0,
      pulledOps: 0,
      gaps: 0,
    };
    expect(deriveSwarmSyncDisplay(null, fakeSyncedTrigger, false)).toEqual({
      labelKey: 'settings.swarm.sync.joining',
      descriptionKey: 'settings.swarm.sync.joinDescription',
      tone: 'warn',
    });
    expect(classifySwarmSyncTriggerFeedback(fakeSyncedTrigger, null, false)).toEqual({
      kind: 'notice',
      key: 'settings.swarm.sync.joinDescription',
    });
    expect(classifySwarmSyncTriggerFeedback(fakeSyncedTrigger, baseSync, false)).toEqual({
      kind: 'notice',
      key: 'settings.swarm.sync.joinDescription',
    });
    for (const state of ['partial', 'offline'] as const) {
      expect(deriveSwarmSyncDisplay({ ...baseSync, mirrorReady: true }, { ...fakeSyncedTrigger, state }, true).labelKey)
        .toBe('settings.swarm.sync.state.idle');
    }
    expect(
      classifySwarmSyncTriggerFeedback(fakeSyncedTrigger, { ...baseSync, paused: true, state: 'paused' }, false),
    ).toEqual({
      kind: 'error',
      key: 'settings.swarm.sync.state.paused',
    });
    expect(
      classifySwarmSyncTriggerFeedback(
        fakeSyncedTrigger,
        { ...baseSync, scopes: [{ scope: 'config', state: 'error' }] },
        false,
      ),
    ).toEqual({
      kind: 'error',
      key: 'settings.swarm.sync.incomplete',
    });
    expect(
      classifySwarmSyncTriggerFeedback(
        { ...fakeSyncedTrigger, state: 'offline' },
        { ...baseSync, state: 'offline' },
        false,
      ),
    ).toEqual({
      kind: 'error',
      key: 'settings.swarm.sync.joinWaiting',
    });
    expect(
      classifySwarmSyncTriggerFeedback(
        { ...fakeSyncedTrigger, mirrorReady: true },
        { ...baseSync, mirrorReady: true },
        true,
      ),
    ).toEqual({
      kind: 'notice',
      key: 'settings.swarm.sync.triggeredToast',
    });
  });

  it('recovers pendingJoinRequestId from /status, handles rejected/expired outcomes, and suppresses no-op background emissions', async () => {
    let statusPayload: Record<string, unknown> = {
      available: true,
      connected: false,
      workspaceReady: false,
      accountState: 'pending',
      pendingJoinRequestId: 'jr-restore-1',
      devices: [],
    };
    let pendingList: Array<Record<string, unknown>> = [];
    let emitCount = 0;

    const request: SwarmRequest = vi.fn(async path => {
      if (path === '/api/yuri/swarm/status') return statusPayload;
      if (path === '/api/yuri/swarm/account/pending') return { requests: pendingList };
      throw httpError(404);
    });

    const controller = createSwarmSettingsController({
      request,
      current: () => true,
      changed: () => { emitCount += 1; },
    });

    await controller.refreshStatus();
    expect(controller.state().pendingJoinRequest?.requestId).toBe('jr-restore-1');
    expect(controller.state().statusPhase).toBe('ready');

    // Identical background refresh emits ZERO times and never toggles statusPhase to loading
    const beforeNoop = emitCount;
    await controller.refreshStatus({ background: true });
    expect(emitCount).toBe(beforeNoop);
    expect(controller.state().statusPhase).toBe('ready');

    // Rejected outcome from gateway background claim clears pending request and records outcome
    statusPayload = {
      available: true,
      connected: false,
      workspaceReady: false,
      accountState: 'rejected',
      devices: [],
    };
    await controller.refreshStatus({ background: true });
    expect(controller.state().pendingJoinRequest).toBeNull();
    expect(controller.state().lastSignInOutcome).toBe('rejected');

    // Expired outcome also recorded cleanly
    statusPayload = {
      available: true,
      connected: false,
      workspaceReady: false,
      accountState: 'expired',
      devices: [],
    };
    await controller.refreshStatus({ background: true });
    expect(controller.state().lastSignInOutcome).toBe('expired');

    // Signed-in approver: background refresh emits ONLY when pendingRequests actually changes
    statusPayload = {
      available: true,
      connected: true,
      workspaceReady: true,
      mirrorReady: true,
      accountState: 'active',
      membershipEpoch: 2,
      self: { issuerId: 'iss', accountId: 'alice', networkId: 'net-1', appId: 'yuri', deviceId: 'dev-a', instanceId: 'inst-a' },
      devices: [{ deviceId: 'dev-a', name: 'Mac A', online: true, mirrorReady: true, services: ['catalog'] }],
    };
    await controller.refreshStatus({ background: true });
    expect(controller.state().pendingRequests).toEqual([]);

    const beforeApproverNoop = emitCount;
    await controller.refreshStatus({ background: true });
    expect(emitCount).toBe(beforeApproverNoop);

    pendingList = [{ requestId: 'jr-new-1', appId: 'yuri', networkId: 'net-1', deviceIdentity: 'dev-b', displayName: 'New Mac' }];
    await controller.refreshStatus({ background: true });
    expect(emitCount).toBe(beforeApproverNoop + 1);
    expect(controller.state().pendingRequests.map(r => r.requestId)).toEqual(['jr-new-1']);
  });

  it('keeps background claimDecision free of busyAction, serializes cancelJoin after in-flight claimDecision, preserves request on cancel failure, and clears on success', async () => {
    const order: string[] = [];
    let releaseClaim!: (value: unknown) => void;
    let cancelFails = true;
    let accountState: 'pending' | 'signed_out' = 'pending';
    let pendingJoinRequestId: string | undefined = 'jr-cancel-1';
    const busyObservedDuringBgClaim: Array<string | null> = [];

    const request: SwarmRequest = vi.fn(async (path: string, method = 'GET', body?: unknown) => {
      if (path === '/api/yuri/swarm/status') {
        return {
          available: true,
          connected: false,
          workspaceReady: false,
          accountState,
          ...(pendingJoinRequestId ? { pendingJoinRequestId } : {}),
          devices: [],
        };
      }
      if (path === '/api/yuri/swarm/account/claimDecision' && method === 'POST') {
        order.push('claim:start');
        return await new Promise(resolve => {
          releaseClaim = value => {
            order.push('claim:end');
            resolve(value);
          };
        });
      }
      if (path === '/api/yuri/swarm/account/cancelJoin' && method === 'POST') {
        order.push(`cancel:${(body as { joinRequestId?: string })?.joinRequestId ?? ''}`);
        if (cancelFails) throw httpError(503, 'Temporary directory failure');
        accountState = 'signed_out';
        pendingJoinRequestId = undefined;
        return { ok: true };
      }
      throw httpError(404);
    });

    const controller = createSwarmSettingsController({
      request,
      current: () => true,
    });
    await controller.refreshStatus();
    expect(controller.state().pendingJoinRequest?.requestId).toBe('jr-cancel-1');

    // Start a background claimDecision -> must NOT set busyAction
    const bgClaim = controller.claimDecision(undefined, { background: true });
    busyObservedDuringBgClaim.push(controller.state().busyAction);
    expect(busyObservedDuringBgClaim).toEqual([null]);

    // Trigger cancelJoin while bgClaim is still in-flight -> must wait for claimDecision to settle first
    const failedCancel = controller.cancelJoin();
    expect(controller.state().busyAction).toBe('account:cancelJoin');
    expect(order).toEqual(['claim:start']);

    // Release bgClaim as still pending -> cancelJoin proceeds and fails -> pending request MUST be preserved
    releaseClaim({ state: 'pending' });
    await bgClaim;
    await expect(failedCancel).rejects.toThrow('Temporary directory failure');
    expect(order).toEqual(['claim:start', 'claim:end', 'cancel:jr-cancel-1']);
    expect(controller.state().pendingJoinRequest?.requestId).toBe('jr-cancel-1');
    expect(controller.state().busyAction).toBeNull();

    // Retry cancelJoin when server succeeds -> clears pending request and refreshes status
    cancelFails = false;
    await controller.cancelJoin();
    expect(controller.state().pendingJoinRequest).toBeNull();
    expect(controller.state().status?.accountState).toBe('signed_out');
    expect(controller.state().busyAction).toBeNull();
  });

  it('skips cancelJoin POST if an in-flight claimDecision activates the device first', async () => {
    let releaseClaim!: (value: unknown) => void;
    let cancelCalled = false;
    let connected = false;

    const request: SwarmRequest = vi.fn(async (path: string, method = 'GET') => {
      if (path === '/api/yuri/swarm/status') {
        return {
          available: true,
          connected,
          workspaceReady: connected,
          accountState: connected ? 'active' : 'pending',
          ...(connected
            ? { self: { issuerId: 'iss', accountId: 'alice', networkId: 'net-1', appId: 'yuri', deviceId: 'dev-a', instanceId: 'inst-a' } }
            : { pendingJoinRequestId: 'jr-race-1' }),
          devices: [],
        };
      }
      if (path === '/api/yuri/swarm/account/pending') return { requests: [] };
      if (path === '/api/yuri/swarm/account/claimDecision' && method === 'POST') {
        return await new Promise(resolve => { releaseClaim = resolve; });
      }
      if (path === '/api/yuri/swarm/account/cancelJoin' && method === 'POST') {
        cancelCalled = true;
        return { ok: true };
      }
      throw httpError(404);
    });

    const controller = createSwarmSettingsController({ request, current: () => true });
    await controller.refreshStatus();

    const bgClaim = controller.claimDecision(undefined, { background: true });
    const cancelPromise = controller.cancelJoin();

    connected = true;
    releaseClaim({
      state: 'active',
      self: { issuerId: 'iss', accountId: 'alice', networkId: 'net-1', appId: 'yuri', deviceId: 'dev-a', instanceId: 'inst-a' },
      membershipEpoch: 2,
    });
    await Promise.all([bgClaim, cancelPromise]);
    expect(cancelCalled).toBe(false);
    expect(controller.state().status?.connected).toBe(true);
    expect(controller.state().pendingJoinRequest).toBeNull();
  });
});
