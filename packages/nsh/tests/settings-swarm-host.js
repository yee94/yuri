import { settingsEngineFixtureScope } from './settings-engine-fixture-scope.js';

/** Synthetic Host aligned with real Gateway /api/yuri/swarm/* routes for headless NSH engine regression. */
export function createHost() {
  const scope = settingsEngineFixtureScope('swarm-settings-fixture');
  let mode = 'normal';
  let accountState = 'signed_out';
  let membershipEpoch = 0;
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
      name: 'Studio Desktop',
      online: true,
      services: ['provider', 'desktop', 'usage'],
      access: 'read-only',
      allowedServices: ['catalog', 'session', 'future-service'],
      policyRevision: 1,
      platform: 'linux',
    },
  ];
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
      { scope: 'config', label: 'Config', state: 'syncing', appliedEntries: 3, totalEntries: 4, remainingBytes: 2048 },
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
  let migrationInventoryRuns = 0;
  let migrationStatus = {
    spaceId: 'space-fixture',
    sourceInstance: 'inst-self',
    generation: 0,
    steps: {
      inventory: { step: 'inventory', status: 'not_started', cursor: null, generation: 0, updatedAt: 0 },
      enroll: { step: 'enroll', status: 'not_started', cursor: null, generation: 0, updatedAt: 0 },
      baseline: { step: 'baseline', status: 'not_started', cursor: null, generation: 0, updatedAt: 0 },
      import: { step: 'import', status: 'not_started', cursor: null, generation: 0, updatedAt: 0 },
      cutover: { step: 'cutover', status: 'not_started', cursor: null, generation: 0, updatedAt: 0 },
      retire: { step: 'retire', status: 'not_started', cursor: null, generation: 0, updatedAt: 0 },
    },
    inventory: null,
    cutoverStates: [],
    retiredAuthCount: 0,
    dataRetention: { legacyDataDeleted: false, secretsDeleted: false },
  };
  const calls = [];

  return {
    call(name, input) {
      if (name === 'connection.list') return scope.connection(input);
      if (name === 'settings.fixture.scope') return scope.control(input);
      if (name === 'settings.fixture.scopeAudit') return scope.audit(input);
      if (name === 'swarm.fixture.mode') {
        mode = input.mode || 'normal';
        return { mode };
      }
      if (name === 'swarm.fixture.calls') {
        return { calls };
      }
      if (name !== 'runtime.request') throw new Error(`Unexpected native call: ${name}`);
      scope.admit(input);
      const { path, method = 'GET', body } = input;
      calls.push({ path, method, body });

      if (mode === 'unavailable') {
        if (path === '/api/yuri/swarm/status') {
          return { status: 200, body: { available: false, connected: false, devices: [], reason: 'Swarm disabled' } };
        }
        return { status: 404, body: { error: 'Not found' } };
      }

      if (path === '/api/yuri/swarm/status' && method === 'GET') {
        if (accountState !== 'active') {
          return {
            status: 200,
            body: {
              available: true,
              connected: false,
              workspaceReady: false,
              accountState,
              membershipEpoch,
              devices: [],
            },
          };
        }
        return {
          status: 200,
          body: {
            available: true,
            connected: true,
            workspaceReady: true,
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
            devices,
          },
        };
      }

      if (path === '/api/yuri/swarm/account/register' && method === 'POST') {
        accountState = 'active';
        membershipEpoch = 1;
        return {
          status: 200,
          body: {
            state: 'active',
            self: {
              issuerId: 'issuer-tandem',
              accountId: body.accountId,
              networkId: 'net-personal',
              appId: 'yuri',
              deviceId: 'dev-self',
              instanceId: 'inst-self',
            },
            membershipEpoch: 1,
            networkId: 'net-personal',
            accountRecoveryKey: 'rk_once_fixture_999',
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

      if (path === '/api/yuri/swarm/account/claimDecision' && method === 'POST') {
        accountState = 'active';
        membershipEpoch = 2;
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
            membershipEpoch: 2,
          },
        };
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
              access: 'read-only',
              allowedServices: ['catalog'],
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

      if (path === '/api/yuri/swarm/permissions' && method === 'PATCH') {
        const target = devices.find(d => d.deviceId === body?.deviceId);
        if (!target) return { status: 404, body: { error: 'Device not found' } };
        if (body.expectedRevision !== target.policyRevision) {
          return { status: 409, body: { error: 'Revision conflict' } };
        }
        if (Array.isArray(body.allowedServices) && body.allowedServices.includes('clipboard') && !body.allowedServices.includes('desktop')) {
          return { status: 400, body: { code: 'invalid_policy', error: 'clipboard requires desktop' } };
        }
        target.access = body.access;
        target.allowedServices = [...body.allowedServices];
        target.policyRevision += 1;
        return {
          status: 200,
          body: {
            access: target.access,
            allowedServices: target.allowedServices,
            policyRevision: target.policyRevision,
          },
        };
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

      if (path === '/api/yuri/swarm/traffic' && method === 'GET') {
        return {
          status: 200,
          body: {
            summary: { activeStreams: 1, bytesSent: 4096, bytesReceived: 8192, retransmits: 0 },
            entries: [
              {
                callId: 'call-1',
                operation: 'provider.open',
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
        return { status: 200, body: syncState };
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

      if (path === '/api/yuri/swarm/migration/status' && method === 'GET') {
        return { status: 200, body: migrationStatus };
      }

      if (path === '/api/yuri/swarm/migration/inventory' && method === 'POST') {
        migrationInventoryRuns += 1;
        const partial = migrationInventoryRuns === 1;
        const snapshot = {
          spaceId: 'space-fixture',
          sourceInstance: 'inst-self',
          runtimeVersion: '0.5.0',
          digest: partial ? 'sha256:part' : 'sha256:full',
          countsByScope: {
            instances: 1,
            tenants: 1,
            sshHosts: 1,
            pairings: 1,
            projects: 2,
            sessions: 6,
            pendingTasks: 0,
            pendingCommands: 0,
          },
          failedSources: partial ? [{ scope: 'pairings', reason: 'auth busy', failedAt: 1000 }] : [],
          complete: !partial,
          capturedAt: 1000,
        };
        migrationStatus = {
          ...migrationStatus,
          inventory: snapshot,
          steps: {
            ...migrationStatus.steps,
            inventory: {
              step: 'inventory',
              status: partial ? 'partial' : 'completed',
              cursor: null,
              generation: 1,
              updatedAt: 1000,
            },
          },
        };
        return { status: 200, body: snapshot };
      }

      if (path === '/api/yuri/swarm/migration/enroll' && method === 'POST') {
        migrationStatus = {
          ...migrationStatus,
          steps: {
            ...migrationStatus.steps,
            enroll: { step: 'enroll', status: 'completed', cursor: null, generation: 1, updatedAt: 1100 },
          },
        };
        return {
          status: 200,
          body: { verifiedCount: 2, deduplicatedCount: 0, frozenCount: 0, rejectedCount: 0, completedAt: 1100 },
        };
      }

      if (path === '/api/yuri/swarm/migration/baseline' && method === 'POST') {
        migrationStatus = {
          ...migrationStatus,
          steps: {
            ...migrationStatus.steps,
            baseline: { step: 'baseline', status: 'completed', cursor: null, generation: 1, updatedAt: 1200 },
          },
        };
        return {
          status: 200,
          body: {
            primaryCommandWriter: 'legacy',
            caughtUpEvents: 1,
            pagesVerified: 1,
            itemsVerified: 6,
            complete: true,
            missingPages: [],
            mismatches: [],
            copiedContentCount: 0,
          },
        };
      }

      if (path === '/api/yuri/swarm/migration/import/preview' && method === 'GET') {
        return {
          status: 200,
          body: {
            readonly: true,
            config: {
              readonly: true,
              sourceFiles: ['~/.config/opencode/opencode.jsonc'],
              items: [{ id: 'native:provider:work', kind: 'provider', sourcePath: '~/.config/opencode/opencode.jsonc', strippedSecretFields: ['apiKey'] }],
            },
            usagePendingReconciliation: 0,
            usageLegacyComplete: true,
            recordedForgottenBarriers: 0,
          },
        };
      }

      if (path === '/api/yuri/swarm/migration/import' && method === 'POST') {
        return {
          status: 200,
          body: {
            ok: true,
            category: body?.category || 'config',
            operationId: body?.operationId || 'op-1',
            status: 'completed',
            deduplicated: false,
            importedCount: 1,
            skippedForgottenCount: 0,
            conflictCount: 0,
          },
        };
      }

      if (path.startsWith('/api/yuri/swarm/migration/preflight') && method === 'GET') {
        return {
          status: 200,
          body: {
            ready: true,
            blockers: [],
            warnings: [],
            pendingCommands: [],
            pendingTasks: [],
            unmapped: [],
            checkedAt: 1300,
          },
        };
      }

      if (path === '/api/yuri/swarm/migration/cutover' && method === 'POST') {
        if (body?.ownerConfirmed !== true) {
          return { status: 400, body: { code: 'owner_confirmation_required', message: 'Owner confirmation required' } };
        }
        const nextGen = (migrationStatus.generation || 0) + 1;
        const nextState = {
          spaceId: 'space-fixture',
          service: body.service,
          readPath: 'swarm',
          writePath: 'swarm',
          confirmedGeneration: nextGen,
          entryMode: 'official',
          updatedAt: 1400,
        };
        migrationStatus = {
          ...migrationStatus,
          generation: nextGen,
          cutoverStates: [
            ...migrationStatus.cutoverStates.filter(s => s.service !== body.service),
            nextState,
          ],
        };
        return { status: 200, body: { ok: true, state: nextState } };
      }

      if (path === '/api/yuri/swarm/migration/rollback' && method === 'POST') {
        if (body?.ownerConfirmed !== true) {
          return { status: 400, body: { code: 'owner_confirmation_required', message: 'Owner confirmation required' } };
        }
        const nextGen = (migrationStatus.generation || 0) + 1;
        const nextState = {
          spaceId: 'space-fixture',
          service: body.service,
          readPath: 'legacy',
          writePath: 'legacy',
          confirmedGeneration: nextGen,
          entryMode: 'official',
          updatedAt: 1500,
        };
        migrationStatus = {
          ...migrationStatus,
          generation: nextGen,
          cutoverStates: [
            ...migrationStatus.cutoverStates.filter(s => s.service !== body.service),
            nextState,
          ],
        };
        return { status: 200, body: { ok: true, state: nextState } };
      }

      if (path === '/api/yuri/swarm/migration/retire' && method === 'POST') {
        if (body?.ownerConfirmed !== true) {
          return { status: 400, body: { code: 'owner_confirmation_required', message: 'Owner confirmation required' } };
        }
        migrationStatus = {
          ...migrationStatus,
          retiredAuthCount: 1,
          steps: {
            ...migrationStatus.steps,
            retire: { step: 'retire', status: 'completed', cursor: null, generation: migrationStatus.generation, updatedAt: 1600 },
          },
        };
        return {
          status: 200,
          body: {
            ok: true,
            cancelledPairingIds: ['pair-1'],
            revokedClientIds: ['relay-old-1'],
            legacyRelayDisabled: true,
            manualHostSwitchDisabled: false,
            preservePush: true,
            preserveBackups: true,
            verifiedEntryModes: ['official'],
            unupgradedDevices: [],
            dataRetention: { legacyDataDeleted: false, secretsDeleted: false },
            retiredAt: 1600,
          },
        };
      }

      return { status: 404, body: { error: `Unhandled path: ${path}` } };
    },
  };
}
