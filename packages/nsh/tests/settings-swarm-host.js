import { settingsEngineFixtureScope } from './settings-engine-fixture-scope.js';

const FIXTURE_RECOVERY_KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

/** Synthetic Host aligned with real Gateway /api/yuri/swarm/* routes for headless NSH engine regression. */
export function createHost() {
  const scope = settingsEngineFixtureScope('local');
  let mode = 'normal';
  let accountState = 'signed_out';
  let membershipEpoch = 0;
  let pendingJoinRequestId;
  let claimBehavior = 'approve';
  let cancelJoinBehavior = 'ok';
  let selfMirrorReady;
  let peerMirrorReady = {};
  let triggerBehavior = 'complete';
  let devices = [
    {
      deviceId: 'dev-self',
      name: 'MacBook Pro',
      online: true,
      services: ['catalog', 'folio', 'session', 'usage', 'config'],
      access: 'off',
      allowedServices: [],
      policyRevision: 0,
      platform: 'macos',
    },
    {
      deviceId: 'dev-desk',
      name: 'Mac Studio',
      online: true,
      services: ['provider', 'desktop', 'usage'],
      access: 'read-only',
      allowedServices: ['catalog', 'session', 'future-service'],
      policyRevision: 1,
      platform: 'macos',
    },
  ];
  devices.push(
    { ...devices[1], deviceId: 'dev-linux', name: 'Ubuntu', platform: 'linux' },
    { ...devices[1], deviceId: 'dev-offline', name: 'Mac mini', online: false },
    { ...devices[1], deviceId: 'dev-current', name: 'iMac' },
  );
  let pendingRequests = [
    {
      requestId: 'jr-phone-1',
      appId: 'yuri',
      networkId: 'net-personal',
      deviceIdentity: 'dev-phone',
      displayName: 'iPhone 16',
      expiresAt: 1900000000000,
    },
  ];
  let syncState = {
    state: 'idle',
    paused: false,
    hosted: { enabled: false, confirmed: false, estimatedBytes: 24576, hostedScopes: ['catalog', 'config'] },
    allowRelayTransit: true,
    missingSources: ['Old Laptop'],
    scopes: [
      { scope: 'catalog', label: 'Catalog', state: 'synced', appliedEntries: 42, totalEntries: 42 },
      {
        scope: 'config',
        label: 'Config',
        state: 'error',
        appliedEntries: 3,
        totalEntries: 4,
        remainingBytes: 2048,
        reason: 'E_SYNC_PEER_UNREACHABLE',
      },
    ],
  };
  let configSnapshot = {
    desiredRevision: 'rev:a=1',
    appliedRevision: 'rev:a=1',
    config: {
      version: 1,
      providers: {
        work: { baseURL: 'http://127.0.0.1:3425', apiKey: { secretRef: 'provider/work' } },
      },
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
      servingInstances: ['inst-self', 'inst-desk'],
      pendingRebuild: false,
      conflicts: [],
      items: [],
    },
  };
  let secretVersion = 0;
  let secretAuthorizedDevices = [];
  let ticketSeq = 0;
  let ticketTtlMs = 120_000;
  const issuerId = 'a'.repeat(64);
  const calls = [];
  const updated = new Set();
  let ticks = 0;

  return {
    call(name, input) {
      if (name === 'connection.list') return scope.connection(input);
      if (name === 'settings.fixture.scope') return scope.control(input);
      if (name === 'camera.canScan') return false;
      if (name === 'desktop.ssh.saved') return { hosts: [
        { label: 'Linux Build', host: 'build.example.test', user: 'dev', port: 2222 },
        { host: 'studio-mac' }, { host: 'lab-server' },
      ], partial: false };
      if (name === 'desktop.ssh.deploy') {
        if (input.owner !== 'dev-self' || input.host !== 'build.example.test' || input.user !== 'dev' || input.port !== 2200) throw new Error('wrong deployment');
        return { deviceId: 'dev-build', instanceId: 'inst-build' };
      }
      if (name === 'desktop.remoteDesktop.status') {
        return { supported: true, enabled: true, ready: true, screenRecording: 'granted', accessibility: true, lockOnDisconnect: true };
      }
      if (name === 'settings.fixture.scopeAudit') return scope.audit(input);
      if (name === 'swarm.fixture.mode') {
        if (typeof input.mode === 'string') mode = input.mode;
        if (typeof input.ticketTtlMs === 'number') ticketTtlMs = input.ticketTtlMs;
        if (typeof input.accountState === 'string') {
          accountState = input.accountState;
          if (accountState === 'active' && membershipEpoch < 1) membershipEpoch = 2;
        }
        if ('pendingJoinRequestId' in input) pendingJoinRequestId = input.pendingJoinRequestId || undefined;
        if (typeof input.claimBehavior === 'string') claimBehavior = input.claimBehavior;
        if (typeof input.cancelJoinBehavior === 'string') cancelJoinBehavior = input.cancelJoinBehavior;
        if ('selfMirrorReady' in input) selfMirrorReady = typeof input.selfMirrorReady === 'boolean' ? input.selfMirrorReady : undefined;
        if (input.peerMirrorReady && typeof input.peerMirrorReady === 'object') peerMirrorReady = { ...peerMirrorReady, ...input.peerMirrorReady };
        if (typeof input.triggerBehavior === 'string') triggerBehavior = input.triggerBehavior;
        if (Array.isArray(input.pendingRequests)) pendingRequests = input.pendingRequests;
        if (input.addPendingRequest) pendingRequests = [...pendingRequests, input.addPendingRequest];
        if (input.syncOverride && typeof input.syncOverride === 'object') syncState = { ...syncState, ...input.syncOverride };
        return { mode, ticketTtlMs, accountState };
      }
      if (name === 'swarm.fixture.calls') {
        return { calls };
      }
      if (name !== 'runtime.request') throw new Error(`Unexpected native call: ${name}`);
      scope.admit(input);
      const { path, method = 'GET', body } = input;
      calls.push({ path, method, body });
      if (path === '/api/yuri/swarm/desktop/offers?refresh=1') {
        return { status: 200, body: { offers: [
          { deviceId: 'dev-desk', instanceId: 'inst-desk' },
          { deviceId: 'dev-desk', instanceId: 'disabled', enabled: false },
          { deviceId: 'dev-linux', instanceId: 'inst-linux' },
        ] } };
      }
      if (path === '/api/yuri/swarm/nodes') {
        return { status: 200, body: { nodes: ['desk','linux','current','offline'].map(id => ({ deviceId: `dev-${id}`, instanceId: `inst-${id}` })) } };
      }
      if (path === '/api/yuri/swarm/nodes/check' || path === '/api/yuri/swarm/nodes/update') {
        const nodes = body.targets.map(({ deviceId, instanceId }) => {
          if (deviceId === 'dev-offline') return {deviceId, instanceId, state:'offline'};
          if (path.endsWith('/update')) {
            updated.add(deviceId);
            return { deviceId, instanceId, state: 'accepted' };
          }
          return deviceId === 'dev-current' || updated.has(deviceId) ? {deviceId, instanceId, state:'current', currentVersion:'1.1.0'} : {deviceId, instanceId, state:'available',currentVersion:'1.0.0',version:'1.1.0'};
        });
        return { status: 200, body: { nodes } };
      }

      if (mode === 'unavailable') {
        if (path === '/api/yuri/swarm/status') {
          return { status: 200, body: { available: false, connected: false, devices: [], reason: 'Swarm disabled' } };
        }
        return { status: 404, body: { error: 'Not found' } };
      }

      if (path === '/api/yuri/swarm/status' && method === 'GET') {
        if (accountState !== 'active') {
          if (mode === 'fresh') return { status: 200, body: { available: false, connected: false, devices: [], reason: 'profile_unconfigured' } };
          return {
            status: 200,
            body: {
              available: true,
              connected: false,
              workspaceReady: false,
              accountState,
              ...(pendingJoinRequestId ? { pendingJoinRequestId } : {}),
              membershipEpoch,
              devices: [],
            },
          };
        }
        const statusDevices = devices.map(device => {
          const override = device.deviceId === 'dev-self' ? selfMirrorReady : peerMirrorReady[device.deviceId];
          return typeof override === 'boolean' ? { ...device, mirrorReady: override } : device;
        });
        return {
          status: 200,
          body: {
            available: true,
            connected: true,
            workspaceReady: true,
            ...(typeof selfMirrorReady === 'boolean' ? { mirrorReady: selfMirrorReady } : {}),
            directoryUrl: 'https://tandem.example.test',
            relayUrl: 'wss://relay.example.test/v1/relay/service-v1',
            accountState: 'active',
            membershipEpoch,
            pendingCount: pendingRequests.length,
            self: {
              issuerId: 'issuer-tandem',
              accountId: 'alice',
              networkId: 'net-personal',
              appId: 'yuri',
              deviceId: 'dev-self',
              instanceId: 'inst-self',
            },
            devices: statusDevices,
          },
        };
      }

      if (path === '/api/yuri/swarm/account/register' && method === 'POST') {
        if (mode === 'fresh' && body.directoryUrl !== 'https://tandem.example.test') return { status: 403, body: { code: 'denied' } };
        accountState = 'active';
        membershipEpoch = 1;
        return {
          status: 200,
          body: {
            state: 'active',
            directoryUrl: 'https://tandem.example.test',
            self: {
              issuerId,
              accountId: body.accountId || 'alice',
              networkId: 'net-' + 'd'.repeat(32),
              appId: 'yuri',
              deviceId: 'dev-self',
              instanceId: 'inst-self',
            },
            membershipEpoch: 1,
            networkId: 'net-' + 'd'.repeat(32),
            accountRecoveryKey: FIXTURE_RECOVERY_KEY,
          },
        };
      }

      if (path === '/api/yuri/swarm/account/signIn' && method === 'POST') {
        accountState = 'pending';
        return {
          status: 200,
          body: {
            state: 'pending',
            joinRequest: {
              requestId: 'jr-self-join',
              appId: 'yuri',
              networkId: body.networkId,
              deviceIdentity: 'dev-self',
              displayName: body.displayName || 'MacBook Pro',
              expiresAt: 1900000000000,
            },
          },
        };
      }

      if (path === '/api/yuri/swarm/account/createLoginTicket' && method === 'POST') {
        if (accountState !== 'active') {
          return { status: 401, body: { code: 'not_signed_in', error: 'Not signed in' } };
        }
        if (body && Object.keys(body).length > 0) {
          return { status: 400, body: { code: 'invalid_argument', error: 'Expected empty body' } };
        }
        ticketSeq += 1;
        const ticket = ticketSeq.toString(16).padStart(64, '0');
        return {
          status: 200,
          body: {
            ticket,
            issuerId,
            expiresAt: Date.now() + ticketTtlMs,
          },
        };
      }

      if (path === '/api/yuri/swarm/account/redeemLoginTicket' && method === 'POST') {
        if (accountState === 'active') {
          return { status: 409, body: { code: 'already_signed_in', error: 'Already signed in' } };
        }
        if (!body || body.issuerId !== issuerId || !/^[0-9a-f]{64}$/.test(String(body.ticket ?? ''))) {
          return { status: 403, body: { code: 'issuer_mismatch', error: 'Invalid login ticket' } };
        }
        accountState = 'pending';
        return {
          status: 200,
          body: {
            state: 'pending',
            accountId: 'alice',
            networkId: 'net-personal',
            joinRequest: {
              requestId: 'jr-ticket-join',
              appId: 'yuri',
              networkId: 'net-personal',
              deviceIdentity: 'dev-self',
              displayName: body.displayName || 'MacBook Pro',
              expiresAt: Date.now() + 120_000,
            },
          },
        };
      }

      if (path === '/api/yuri/swarm/account/claimDecision' && method === 'POST') {
        if (claimBehavior === 'pending') {
          return { status: 200, body: { state: 'pending' } };
        }
        if (claimBehavior === 'rejected' || claimBehavior === 'expired') {
          accountState = claimBehavior;
          pendingJoinRequestId = undefined;
          return { status: 200, body: { state: claimBehavior } };
        }
        accountState = 'active';
        pendingJoinRequestId = undefined;
        membershipEpoch = Math.max(membershipEpoch + 1, 2);
        return {
          status: 200,
          body: {
            state: 'active',
            self: {
              issuerId: 'issuer-tandem',
              accountId: 'alice',
              networkId: 'net-personal',
              appId: 'yuri',
              deviceId: 'dev-self',
              instanceId: 'inst-self',
            },
            membershipEpoch,
          },
        };
      }

      if (path === '/api/yuri/swarm/account/cancelJoin' && method === 'POST') {
        if (cancelJoinBehavior === 'fail') {
          return { status: 503, body: { code: 'unavailable', error: 'cancel failed' } };
        }
        accountState = 'signed_out';
        pendingJoinRequestId = undefined;
        return { status: 200, body: { ok: true } };
      }

      if (path === '/api/yuri/swarm/account/recover' && method === 'POST') {
        if (body?.accountRecoveryKey !== FIXTURE_RECOVERY_KEY) {
          return { status: 403, body: { code: 'invalid_recovery_key', error: 'Invalid recovery key' } };
        }
        if (typeof body?.expectedEpoch === 'number' && body.expectedEpoch < membershipEpoch) {
          return { status: 409, body: { code: 'stale_membership', latestEpoch: membershipEpoch } };
        }
        accountState = 'active';
        membershipEpoch = Math.max(membershipEpoch + 1, (body?.expectedEpoch ?? 1) + 1);
        return {
          status: 200,
          body: {
            state: 'active',
            self: {
              issuerId: 'issuer-tandem',
              accountId: body.accountId,
              networkId: body.networkId,
              appId: 'yuri',
              deviceId: 'dev-self',
              instanceId: 'inst-self',
            },
            membershipEpoch,
          },
        };
      }

      if (path === '/api/yuri/swarm/account/signOut' && method === 'POST') {
        accountState = 'signed_out';
        return { status: 200, body: { ok: true } };
      }

      if (path === '/api/yuri/swarm/account/pending' && method === 'GET') {
        return { status: 200, body: { requests: pendingRequests } };
      }

      if (path === '/api/yuri/swarm/account/approve' && method === 'POST') {
        const target = pendingRequests.find(r => r.requestId === body?.joinRequestId);
        pendingRequests = pendingRequests.filter(r => r.requestId !== body?.joinRequestId);
        membershipEpoch += 1;
        if (target) {
          devices = [
            ...devices,
            {
              deviceId: target.deviceIdentity,
              name: target.displayName || target.deviceIdentity,
              online: true,
              services: [],
              access: 'off',
              allowedServices: [],
              policyRevision: 0,
              platform: 'ios',
            },
          ];
        }
        return {
          status: 200,
          body: { requestId: body?.joinRequestId, decision: 'approved', membershipEpoch },
        };
      }

      if (path === '/api/yuri/swarm/device-profile' && method === 'PATCH') {
        const device = devices.find(d => d.deviceId === body.deviceId);
        if (!device || body.expectedRevision !== (device.fleetProfile?.revision ?? 0)) return { status: 409, body: {} };
        device.fleetProfile = { name: body.name, description: body.description, revision: body.expectedRevision + 1 };
        return { status: 200, body: device.fleetProfile };
      }
      if (path === '/api/hosts/self/metadata' && method === 'PATCH') {
        devices[0].access = body.agentAccess;
        return { status: 200, body: { hostId: 'self', annotations: { agentAccess: body.agentAccess } } };
      }

      if (path === '/api/yuri/swarm/services' && method === 'GET') {
        return {
          status: 200,
          body: {
            services: [
              {
                service: 'provider',
                instanceId: 'inst-desk',
                deviceId: 'dev-desk',
                deviceName: 'Studio Desktop',
                revision: 'r5',
                health: 'healthy',
                transport: 'direct',
                latencyMs: 9,
              },
            ],
          },
        };
      }

      if (path === '/api/yuri/swarm/traffic?sample=1' && method === 'GET') {
        ticks++;
        return { status: 200, body: { epoch: 'fixture', at: ticks * 1000, sent: 4096 + ticks * 2048, received: 8192 + ticks * 5120, active: 1 } };
      }
      if (path === '/api/yuri/swarm/traffic?export=1' && method === 'GET') {
        return { status: 200, body: { schema: 'yuri.swarm.diagnostics/1', timeline: [{ run: 1, work: 1, state: 'waiting', elapsedMs: 350, scopeClass: 'body', gaps: 2 }], entries: [] } };
      }
      if (path === '/api/yuri/swarm/traffic?local=1' && method === 'GET') {
        return {
          status: 200,
          body: {
            summary: { activeStreams: 1, bytesSent: 4096, bytesReceived: 8192, retransmits: 0 },
            timeline: [
              { run: 1, work: 1, state: 'waiting', elapsedMs: 110, scopeClass: 'body', waitReason: 'upstream_ack' },
              { run: 2, work: 2, state: 'completed', elapsedMs: 180, scopeClass: 'catalog' },
              { run: 1, work: 1, state: 'waiting', elapsedMs: 150, scopeClass: 'body', waitReason: 'private_wait' },
              { run: 1, work: 1, attempt: 1, source: 1, state: 'waiting', elapsedMs: 220, scopeClass: 'body', waitReason: 'source_lost', gaps: 3 },
              { run: 1, work: 1, attempt: 2, source: 2, sourceChanged: true, state: 'waiting', elapsedMs: 350, scopeClass: 'body', waitReason: 'storage', gaps: 2, stagedBytes: 4096 },
            ],
            entries: [
              {
                callId: 'call-1',
                operation: 'provider.open',
                routes: [{ segment: 1, attempt: 1, transport: 'relay', relayCount: 2, confidence: 'stale', rttMs: 62 },
                  { segment: 2, attempt: 1, transport: 'direct', decision: 'switched', rttMs: 31, confidence: 'high', reason: 'lower_rtt' },
                  { segment: 3, transport: 'relay', decision: 'rejected', reason: 'no_exit' },
                  { segment: 4, transport: 'relay', decision: 'retained', reason: 'hold_down' },
                  { segment: 5, transport: 'relay', decision: 'private_decision', reason: 'private_reason', confidence: 'private_confidence' }],
                sourceDevice: 'MacBook Pro',
                targetDevice: 'Studio Desktop',
                transport: 'direct',
                status: 'completed',
                bytesSent: 1024,
                bytesReceived: 2048,
              },
            ],
          },
        };
      }

      if (path === '/api/yuri/swarm/provider/traffic' && method === 'GET') {
        return {
          status: 200,
          body: {
            records: [
              {
                callId: 'call-1',
                providerId: 'work',
                sourceInstanceId: 'inst-self',
                targetInstanceId: 'inst-desk',
                transport: 'direct',
                outcome: 'succeeded',
                selectionReason: 'direct_healthy',
                bytesSent: 1024,
                bytesReceived: 2048,
                firstByteMs: 140,
                durationMs: 320,
                httpStatus: 200,
              },
            ],
          },
        };
      }

      if (path === '/api/yuri/swarm/sync/status' && method === 'GET') {
        return {
          status: 200,
          body: {
            ...syncState,
            ...(typeof selfMirrorReady === 'boolean' && !('mirrorReady' in syncState) ? { mirrorReady: selfMirrorReady } : {}),
          },
        };
      }

      if (path === '/api/yuri/swarm/sync/policy' && method === 'PUT') {
        if (typeof body?.hostedEnabled === 'boolean') syncState.hosted.enabled = body.hostedEnabled;
        if (typeof body?.hostedConfirmed === 'boolean') syncState.hosted.confirmed = body.hostedConfirmed;
        if (typeof body?.allowRelayTransit === 'boolean') syncState.allowRelayTransit = body.allowRelayTransit;
        if (typeof body?.paused === 'boolean') {
          syncState.paused = body.paused;
          syncState.state = body.paused ? 'paused' : 'idle';
        }
        return { status: 200, body: { ok: true } };
      }

      if (path === '/api/yuri/swarm/sync/trigger' && method === 'POST') {
        if (triggerBehavior === 'paused') {
          return { status: 409, body: { state: 'paused', mirrorReady: false } };
        }
        if (triggerBehavior === 'fakeSyncedNotReady') {
          return {
            status: 200,
            body: { state: 'synced', mirrorReady: false, peersAttempted: 1, peersSucceeded: 1, peersSkippedUnauthorized: 0, pushedOps: 0, pulledOps: 0, gaps: 0 },
          };
        }
        if (triggerBehavior === 'joining') {
          return {
            status: 200,
            body: { state: 'partial', mirrorReady: false, peersAttempted: 1, peersSucceeded: 1, peersSkippedUnauthorized: 0, pushedOps: 1, pulledOps: 2, gaps: 0 },
          };
        }
        syncState = {
          ...syncState,
          state: 'idle',
          ...(typeof selfMirrorReady === 'boolean' ? { mirrorReady: selfMirrorReady } : {}),
          missingSources: [],
          scopes: [
            { scope: 'catalog', label: 'Catalog', state: 'synced', appliedEntries: 42, totalEntries: 42 },
            { scope: 'config', label: 'Config', state: 'synced', appliedEntries: 4, totalEntries: 4 },
          ],
        };
        return {
          status: 200,
          body: { state: 'synced', peersAttempted: 1, peersSucceeded: 1, peersSkippedUnauthorized: 0, pushedOps: 1, pulledOps: 2, gaps: 0 },
        };
      }

      if (path === '/api/yuri/swarm/config' && method === 'GET') {
        return { status: 200, body: configSnapshot };
      }

      if (path === '/api/yuri/swarm/config/providers' && method === 'GET') {
        return {
          status: 200,
          body: {
            providers: [
              {
                providerId: 'work',
                baseURL: 'http://127.0.0.1:3425',
                secretRef: 'provider/work',
                credentialVersion: secretVersion,
                bindingRevision: 'rev:a=1:bh-work-1',
                bindingHash: 'bh-work-1',
                enabled: true,
                suspended: false,
                localAuthorized: secretVersion > 0,
              },
            ],
          },
        };
      }

      if (path === '/api/yuri/swarm/config/secrets' && method === 'GET') {
        return {
          status: 200,
          body: {
            secrets: secretVersion > 0
              ? [
                  {
                    secretRef: 'provider/work',
                    purpose: 'provider',
                    credentialVersion: secretVersion,
                    hasLocalValue: true,
                    authorizedDevices: [...secretAuthorizedDevices],
                    bindingHash: 'bh-work-1',
                  },
                ]
              : [],
          },
        };
      }

      if (path === '/api/yuri/swarm/config/secrets' && method === 'POST') {
        secretVersion += 1;
        return {
          status: 200,
          body: {
            secretRef: body?.secretRef || 'provider/work',
            purpose: 'provider',
            credentialVersion: secretVersion,
            hasLocalValue: true,
            authorizedDevices: [...secretAuthorizedDevices],
            bindingHash: 'bh-work-1',
          },
        };
      }

      if (path === '/api/yuri/swarm/config/secrets/grants' && method === 'POST') {
        if (secretVersion === 0) return { status: 400, body: { error: 'Secret not found' } };
        if (body?.action === 'revoke') {
          secretAuthorizedDevices = secretAuthorizedDevices.filter(id => id !== body?.deviceId);
          return { status: 200, body: { revoked: true } };
        }
        if (body?.deviceId && !secretAuthorizedDevices.includes(body.deviceId)) {
          secretAuthorizedDevices = [...secretAuthorizedDevices, body.deviceId].sort();
        }
        return {
          status: 200,
          body: {
            grant: {
              secretRef: body?.secretRef,
              deviceId: body?.deviceId,
              credentialVersion: secretVersion,
              bindingHash: body?.bindingHash || 'bh-work-1',
              revoked: false,
            },
          },
        };
      }

      if (path === '/api/yuri/swarm/config/patch' && method === 'POST') {
        const nextRev = 'rev:a=2';
        configSnapshot = {
          ...configSnapshot,
          desiredRevision: nextRev,
          appliedRevision: nextRev,
          config: {
            ...configSnapshot.config,
            ...(body.changes || {}),
          },
          status: { ...configSnapshot.status, desiredRevision: nextRev, appliedRevision: nextRev },
        };
        return {
          status: 200,
          body: {
            ok: true,
            revision: nextRev,
            appliedRevision: nextRev,
            deduplicated: false,
            conflicts: [],
            status: configSnapshot.status,
          },
        };
      }

      if (path === '/api/yuri/swarm/config/file/reconcile' && method === 'POST') {
        return { status: 200, body: { ok: true, changed: false, revision: configSnapshot.appliedRevision, pendingRebuild: false } };
      }

      if (path === '/api/yuri/swarm/config/native-import/preview' && method === 'GET') {
        return {
          status: 200,
          body: {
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
          },
        };
      }

      if (path === '/api/yuri/swarm/config/native-import/apply' && method === 'POST') {
        return {
          status: 200,
          body: {
            ok: true,
            revision: 'rev:a=3',
            appliedRevision: 'rev:a=3',
            deduplicated: false,
            conflicts: [],
            status: configSnapshot.status,
          },
        };
      }

      return { status: 404, body: { error: `Unhandled path: ${path}` } };
    },
  };
}
