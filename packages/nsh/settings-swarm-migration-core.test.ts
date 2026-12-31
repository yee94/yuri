import { describe, expect, it, vi } from 'vitest';
import {
  createSwarmSettingsController,
  type SwarmRequest,
} from './settings-swarm-core';
import {
  hasSwarmLegacyMigrationActivity,
  parseSwarmMigrationStatus,
  SWARM_CUTOVER_SERVICES,
} from './settings-swarm-migration-core';

function httpError(status: number, body?: Record<string, unknown>) {
  return Object.assign(new Error((body?.message as string) || `HTTP ${status}`), {
    status,
    code: body?.code,
    body,
  });
}

function makeMigrationStatus(overrides: Record<string, unknown> = {}) {
  return {
    spaceId: 'space-1',
    sourceInstance: 'inst-a',
    generation: 1,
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
    ...overrides,
  };
}

describe('settings-swarm-migration-core (YL-api.md contract)', () => {
  it('keeps UI quiet when no legacy network or migration activity exists, and detects active legacy pairings or progress', () => {
    const clean = parseSwarmMigrationStatus(makeMigrationStatus());
    expect(clean.dataRetention).toEqual({ legacyDataDeleted: false, secretsDeleted: false });
    expect(hasSwarmLegacyMigrationActivity(clean)).toBe(false);

    const withPairings = parseSwarmMigrationStatus(
      makeMigrationStatus({
        inventory: {
          spaceId: 'space-1',
          sourceInstance: 'inst-a',
          runtimeVersion: '0.5.0',
          digest: 'sha256:abc',
          countsByScope: {
            instances: 1,
            tenants: 1,
            sshHosts: 1,
            pairings: 2,
            projects: 3,
            sessions: 12,
            pendingTasks: 0,
            pendingCommands: 0,
          },
          failedSources: [],
          complete: true,
          capturedAt: 1000,
        },
      }),
    );
    expect(hasSwarmLegacyMigrationActivity(withPairings)).toBe(true);

    const withCutover = parseSwarmMigrationStatus(
      makeMigrationStatus({
        cutoverStates: [
          {
            spaceId: 'space-1',
            service: 'catalog',
            readPath: 'swarm',
            writePath: 'swarm',
            confirmedGeneration: 2,
            entryMode: 'official',
            updatedAt: 2000,
          },
        ],
      }),
    );
    expect(hasSwarmLegacyMigrationActivity(withCutover)).toBe(true);
    expect(SWARM_CUTOVER_SERVICES).toEqual([
      'catalog',
      'session',
      'config',
      'provider',
      'automation',
      'usage',
      'desktop',
    ]);
  });

  it('surfaces inventory failures, blocks cutover/rollback/retire without ownerConfirmed, and never reports success on failed YL responses', async () => {
    const calls: Array<{ path: string; method: string; body?: unknown }> = [];
    let currentStatus = makeMigrationStatus();

    const request: SwarmRequest = vi.fn(async (path: string, method = 'GET', body?: unknown) => {
      calls.push({ path, method, body });
      if (path === '/api/yuri/swarm/migration/status' && method === 'GET') {
        return currentStatus;
      }
      if (path === '/api/yuri/swarm/migration/inventory' && method === 'POST') {
        const snapshot = {
          spaceId: 'space-1',
          sourceInstance: 'inst-a',
          runtimeVersion: '0.5.0',
          digest: 'sha256:partial',
          countsByScope: {
            instances: 1,
            tenants: 1,
            sshHosts: 2,
            pairings: 1,
            projects: 4,
            sessions: 9,
            pendingTasks: 0,
            pendingCommands: 0,
          },
          failedSources: [{ scope: 'pairings', reason: 'auth store busy', failedAt: 1234 }],
          complete: false,
          capturedAt: 1234,
        };
        currentStatus = makeMigrationStatus({
          inventory: snapshot,
          steps: {
            ...makeMigrationStatus().steps,
            inventory: { step: 'inventory', status: 'partial', cursor: null, generation: 1, error: 'pairings failed', updatedAt: 1234 },
          },
        });
        return snapshot;
      }
      if (path === '/api/yuri/swarm/migration/import' && method === 'POST') {
        return {
          ok: false,
          category: 'usage',
          operationId: (body as { operationId: string }).operationId,
          sourceId: 'local',
          status: 'failed',
          deduplicated: false,
          error: 'usage ledger locked',
          updatedAt: 2000,
        };
      }
      if (path === '/api/yuri/swarm/migration/cutover' && method === 'POST') {
        throw httpError(503, { code: 'service_hook_missing', message: 'Cutover hook not wired yet' });
      }
      if (path === '/api/yuri/swarm/migration/rollback' && method === 'POST') {
        throw httpError(503, { code: 'service_hook_missing', message: 'Rollback hook not wired yet' });
      }
      if (path === '/api/yuri/swarm/migration/retire' && method === 'POST') {
        throw httpError(409, { code: 'cutover_required', message: 'At least one service must cut over first' });
      }
      throw httpError(404);
    });

    const controller = createSwarmSettingsController({ request, current: () => true });
    await controller.refreshMigration();
    expect(controller.state().migrationPhase).toBe('ready');

    // Partial inventory preserves failedSources and reports complete=false (never hides failure)
    const inv = await controller.runMigrationInventory();
    expect(inv.complete).toBe(false);
    expect(inv.failedSources).toHaveLength(1);
    expect(inv.failedSources[0]?.scope).toBe('pairings');

    // Failed import (ok: false) MUST throw instead of reporting success
    await expect(controller.runMigrationImport({ category: 'usage' })).rejects.toThrow('usage ledger locked');

    // Missing ownerConfirmed is rejected locally before sending HTTP request
    await expect(
      controller.cutoverMigrationService('catalog', { ownerConfirmed: false }),
    ).rejects.toThrow('OWNER_CONFIRMATION_REQUIRED');
    await expect(
      controller.rollbackMigrationService('catalog', { ownerConfirmed: false }),
    ).rejects.toThrow('OWNER_CONFIRMATION_REQUIRED');
    await expect(
      controller.retireLegacyNetwork({ ownerConfirmed: false }),
    ).rejects.toThrow('OWNER_CONFIRMATION_REQUIRED');
    expect(calls.filter(c => c.path.includes('/cutover') || c.path.includes('/rollback') || c.path.includes('/retire'))).toHaveLength(0);

    // Backend 503 / 409 rejections propagate as errors and never fake success
    await expect(
      controller.cutoverMigrationService('catalog', { ownerConfirmed: true }),
    ).rejects.toThrow('Cutover hook not wired yet');
    await expect(
      controller.rollbackMigrationService('catalog', { ownerConfirmed: true }),
    ).rejects.toThrow('Rollback hook not wired yet');
    await expect(
      controller.retireLegacyNetwork({ ownerConfirmed: true }),
    ).rejects.toThrow('At least one service must cut over first');

    // Verify no spoofed identity/bypass fields are ever sent
    for (const call of calls) {
      if (call.body && typeof call.body === 'object') {
        const b = call.body as Record<string, unknown>;
        expect('principal' in b).toBe(false);
        expect('verified' in b).toBe(false);
        expect('verifiedEntryModes' in b).toBe(false);
        expect('allowPartialRetire' in b).toBe(false);
      }
    }
  });

  it('completes inventory -> enroll -> baseline -> import -> preflight -> cutover -> rollback -> retire when backend succeeds', async () => {
    const calls: Array<{ path: string; method: string; body?: unknown }> = [];
    let cutoverState = {
      spaceId: 'space-1',
      service: 'catalog',
      readPath: 'legacy',
      writePath: 'legacy',
      confirmedGeneration: 0,
      entryMode: 'official',
      updatedAt: 1000,
    };
    let retiredAuthCount = 0;

    const request: SwarmRequest = vi.fn(async (path: string, method = 'GET', body?: unknown) => {
      calls.push({ path, method, body });
      if (path === '/api/yuri/swarm/migration/status' && method === 'GET') {
        return makeMigrationStatus({
          generation: cutoverState.confirmedGeneration,
          cutoverStates: [cutoverState],
          retiredAuthCount,
        });
      }
      if (path === '/api/yuri/swarm/migration/enroll' && method === 'POST') {
        return {
          spaceId: 'space-1',
          sourceInstance: 'inst-a',
          generation: 1,
          verifiedCount: 3,
          deduplicatedCount: 0,
          frozenCount: 0,
          rejectedCount: 0,
          mappings: [],
          completedAt: 1100,
        };
      }
      if (path === '/api/yuri/swarm/migration/baseline' && method === 'POST') {
        return {
          spaceId: 'space-1',
          sourceInstance: 'inst-a',
          generation: 1,
          primaryCommandWriter: 'legacy',
          cutpoint: { eventSeq: 42, capturedAt: 1200 },
          caughtUpEvents: 2,
          pagesVerified: 2,
          itemsVerified: 25,
          nextCursor: null,
          complete: true,
          missingPages: [],
          incompletePartitions: [],
          mismatches: [],
          copiedContentCount: 0,
          updatedAt: 1200,
        };
      }
      if (path === '/api/yuri/swarm/migration/import/preview' && method === 'GET') {
        return {
          readonly: true,
          config: {
            readonly: true,
            sourceFiles: ['~/.config/opencode/opencode.jsonc'],
            items: [{ id: 'native:provider:work', kind: 'provider', sourcePath: '~/.config/opencode/opencode.jsonc', strippedSecretFields: ['apiKey'] }],
          },
          usagePendingReconciliation: 2,
          usageLegacyComplete: false,
          recordedForgottenBarriers: 1,
        };
      }
      if (path === '/api/yuri/swarm/migration/import' && method === 'POST') {
        return {
          ok: true,
          category: (body as { category: string }).category,
          operationId: (body as { operationId: string }).operationId,
          sourceId: 'local',
          status: 'completed',
          deduplicated: false,
          importedCount: 1,
          skippedForgottenCount: 0,
          conflictCount: 0,
          updatedAt: 1300,
        };
      }
      if (path.startsWith('/api/yuri/swarm/migration/preflight') && method === 'GET') {
        return {
          spaceId: 'space-1',
          sourceInstance: 'inst-a',
          service: 'catalog',
          ready: true,
          blockers: [],
          warnings: [],
          counts: {
            migratedMappings: 3,
            verifiedMappings: 3,
            frozenMappings: 0,
            baselineItemsVerified: 25,
            baselineMismatches: 0,
            configConflicts: 0,
            usagePendingReconciliation: 0,
          },
          unmapped: [],
          pendingCommands: [],
          pendingTasks: [],
          checkedAt: 1400,
        };
      }
      if (path === '/api/yuri/swarm/migration/cutover' && method === 'POST') {
        cutoverState = { ...cutoverState, readPath: 'swarm', writePath: 'swarm', confirmedGeneration: 1 };
        return { ok: true, state: cutoverState };
      }
      if (path === '/api/yuri/swarm/migration/rollback' && method === 'POST') {
        cutoverState = { ...cutoverState, readPath: 'legacy', writePath: 'legacy', confirmedGeneration: 2 };
        return { ok: true, state: cutoverState };
      }
      if (path === '/api/yuri/swarm/migration/retire' && method === 'POST') {
        retiredAuthCount = 2;
        return {
          ok: true,
          cancelledPairingIds: ['pair-1'],
          revokedClientIds: ['relay-client-1'],
          legacyRelayDisabled: true,
          manualHostSwitchDisabled: false,
          preservePush: true,
          preserveBackups: true,
          verifiedEntryModes: ['official'],
          unupgradedDevices: [],
          dataRetention: { legacyDataDeleted: false, secretsDeleted: false },
          retiredAt: 1600,
        };
      }
      throw httpError(404);
    });

    const controller = createSwarmSettingsController({ request, current: () => true });
    const enroll = await controller.runMigrationEnroll();
    expect(enroll.verifiedCount).toBe(3);

    const baseline = await controller.runMigrationBaseline();
    expect(baseline.complete).toBe(true);
    expect(baseline.itemsVerified).toBe(25);

    const preview = await controller.loadMigrationImportPreview();
    expect(preview.usagePendingReconciliation).toBe(2);
    expect(preview.config?.items[0]?.id).toBe('native:provider:work');

    const imported = await controller.runMigrationImport({ category: 'config', itemIds: ['native:provider:work'] });
    expect(imported.ok).toBe(true);

    const preflight = await controller.runMigrationPreflight('catalog');
    expect(preflight.ready).toBe(true);

    const cutover = await controller.cutoverMigrationService('catalog', { ownerConfirmed: true, expectedGeneration: 0 });
    expect(cutover.ok).toBe(true);
    expect(controller.state().migration?.cutoverStates[0]?.writePath).toBe('swarm');

    const rolled = await controller.rollbackMigrationService('catalog', { ownerConfirmed: true, expectedGeneration: 1 });
    expect(rolled.ok).toBe(true);
    expect(controller.state().migration?.cutoverStates[0]?.writePath).toBe('legacy');

    const retired = await controller.retireLegacyNetwork({ ownerConfirmed: true });
    expect(retired.ok).toBe(true);
    expect(retired.preservePush).toBe(true);
    expect(retired.dataRetention).toEqual({ legacyDataDeleted: false, secretsDeleted: false });
    expect(controller.state().migration?.retiredAuthCount).toBe(2);
  });
});
