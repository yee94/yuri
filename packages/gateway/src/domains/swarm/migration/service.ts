import { Context as EffectContext, Effect, Layer, type Scope } from 'effect';
import type { LegacyMigrationEntry } from '../catalog/types.ts';
import type { Caller, Context, Identity } from '../contracts.ts';
import { applyChecklistUpdate, runBaselineReconciliation } from './baseline.ts';
import {
  buildAuditExport,
  checkGenerationActive,
  evaluateLegacyAuth,
  executeLegacyRetirement,
  executeServiceCutover,
  executeServiceRollback,
  runPreflightCheck,
} from './cutover.ts';
import { buildImportPreview, cancelMigrationImport, executeMigrationImport } from './imports.ts';
import { runEnrollment, runReadOnlyInventory } from './inventory.ts';
import { deriveMigrationSpaceId, MigrationStore } from './store.ts';
import {
  ALL_CUTOVER_SERVICES,
  type BaselineReport,
  type CancelImportResult,
  type ChecklistItemRecord,
  type ChecklistSelectionInput,
  type CutoverServiceInput,
  type CutoverServiceResult,
  type EnrollMigrationInput,
  type EnrollMigrationReport,
  type GenerationCheckResult,
  type InventoryScope,
  type InventorySnapshot,
  type MigrationAuditExport,
  type MigrationEntryMode,
  type MigrationFeature,
  type MigrationImportPreview,
  type MigrationImportReport,
  type MigrationMappingRecord,
  type MigrationMappingStatus,
  type MigrationOptions,
  type MigrationStatusSnapshot,
  type PreflightReport,
  type RetireLegacyNetworkInput,
  type RetireLegacyNetworkResult,
  type RollbackServiceInput,
  type RollbackServiceResult,
  type RunBaselineInput,
  type RunImportInput,
  type RunInventoryInput,
  type SwarmCutoverService,
  type UpdateChecklistInput,
  type UpdateChecklistReport,
  type VerifyLegacyAuthInput,
  type VerifyLegacyAuthResult,
} from './types.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function noStoreJson(payload: unknown, status = 200): Response {
  return Response.json(payload, {
    status,
    headers: { 'cache-control': 'private, no-store' },
  });
}

function detectIdentitySpoofing(
  body: Record<string, unknown>,
  caller: Identity,
  expectedSpaceId: string,
): string | null {
  if ('principal' in body || 'caller' in body) {
    return 'Request payload must not supply principal or caller identity';
  }
  if (typeof body.spaceId === 'string' && body.spaceId !== expectedSpaceId) {
    return 'Request payload spaceId does not match authenticated space';
  }
  if (typeof body.issuerId === 'string' && body.issuerId !== caller.issuerId) {
    return 'Request payload issuerId does not match authenticated principal';
  }
  if (typeof body.accountId === 'string' && body.accountId !== caller.accountId) {
    return 'Request payload accountId does not match authenticated principal';
  }
  if (typeof body.networkId === 'string' && body.networkId !== caller.networkId) {
    return 'Request payload networkId does not match authenticated principal';
  }
  if (typeof body.appId === 'string' && body.appId !== caller.appId) {
    return 'Request payload appId does not match authenticated principal';
  }
  // Reject self-asserted verification / bypass claims in HTTP payloads!
  if (
    'verified' in body ||
    'verifiedDevices' in body ||
    'verifiedEntryModes' in body ||
    'allowPartialRetire' in body ||
    'selfHostedDirectoryUrl' in body
  ) {
    return 'Request payload must not supply self-asserted verification or retirement bypass claims';
  }
  return null;
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  if (request.method === 'GET' || request.method === 'HEAD') return {};
  const text = await request.text();
  if (!text.trim()) return {};
  const parsed = JSON.parse(text) as unknown;
  if (!isRecord(parsed)) {
    throw new Error('Request body must be a JSON object');
  }
  return parsed;
}

export function createMigration(context: Context, options: MigrationOptions = {}): MigrationFeature {
  const self = context.network.self;
  const spaceId = deriveMigrationSpaceId(self);
  const defaultSourceInstance = options.sourceInstance ?? self.instanceId;
  const localGatewayId = options.gatewayId ?? self.instanceId;
  const runtimeVersion = options.runtimeVersion ?? options.inventorySource?.runtimeVersion ?? 'unknown';
  const now = options.now ?? Date.now;

  let store: MigrationStore | null = null;
  let closed = false;
  const activeImports = new Map<string, AbortController>();

  const initPromise: Promise<MigrationStore> = MigrationStore.open(context.dataDir, options.db).then((opened) => {
    if (closed) {
      opened.close();
      throw new Error('Migration feature is closed');
    }
    store = opened;
    if (options.runtimeGate) {
      const retireProgress = opened.getProgress(spaceId, defaultSourceInstance, 'retire');
      const retiredAuths = opened.listRetiredAuth(spaceId);
      const manualHostDisabled = retiredAuths.some((r) => r.kind === 'manual_host');
      options.runtimeGate.reconcileFromStore({
        cutoverStates: opened.listCutoverStates(spaceId),
        manualHostSwitchDisabled: manualHostDisabled,
        legacyNetworkRetired: retireProgress.status === 'completed',
      });
    }
    return opened;
  });

  const ensureStore = async (): Promise<MigrationStore> => {
    if (closed) throw new Error('Migration feature is closed');
    if (store) return store;
    return initPromise;
  };

  const getStatus = async (sourceInstance = defaultSourceInstance): Promise<MigrationStatusSnapshot> => {
    const s = await ensureStore();
    return {
      spaceId,
      sourceInstance,
      generation: s.getGlobalGeneration(spaceId),
      steps: s.getAllProgress(spaceId, sourceInstance),
      inventory: s.loadInventorySnapshot(spaceId, sourceInstance),
      cutoverStates: s.listCutoverStates(spaceId),
      retiredAuthCount: s.countRetiredAuth(spaceId),
      ...(options.runtimeGate ? { runtimeGate: options.runtimeGate.snapshot() } : {}),
      dataRetention: {
        legacyDataDeleted: false,
        secretsDeleted: false,
      },
    };
  };

  const runInventory = async (input: RunInventoryInput = {}): Promise<InventorySnapshot> => {
    const s = await ensureStore();
    return runReadOnlyInventory({
      store: s,
      spaceId,
      sourceInstance: input.sourceInstance ?? defaultSourceInstance,
      runtimeVersion,
      source: options.inventorySource,
      scopes: input.scopes,
      now,
    });
  };

  const runEnroll = async (input: EnrollMigrationInput = {}): Promise<EnrollMigrationReport> => {
    const s = await ensureStore();
    return runEnrollment({
      context,
      store: s,
      spaceId,
      sourceInstance: input.sourceInstance ?? defaultSourceInstance,
      localGatewayId,
      localDeviceName: options.deviceName,
      catalog: options.catalog,
      verifyInstanceBinding: options.verifyInstanceBinding,
      listVerifiedDevices: options.listVerifiedDevices,
      enrollInput: input,
      now,
    });
  };

  const listMappings = async (
    filter?: { readonly status?: MigrationMappingStatus; readonly sourceInstance?: string },
  ): Promise<readonly MigrationMappingRecord[]> => {
    const s = await ensureStore();
    return s.listMappings(spaceId, {
      status: filter?.status,
      sourceInstance: filter?.sourceInstance ?? defaultSourceInstance,
    });
  };

  const runBaseline = async (input: RunBaselineInput = {}): Promise<BaselineReport> => {
    const s = await ensureStore();
    return runBaselineReconciliation({
      context,
      store: s,
      spaceId,
      sourceInstance: input.sourceInstance ?? defaultSourceInstance,
      localGatewayId,
      catalog: options.catalog,
      legacyPages: options.legacyPages,
      baselineInput: input,
      now,
    });
  };

  const getChecklist = async (sourceInstance = defaultSourceInstance): Promise<readonly ChecklistItemRecord[]> => {
    const s = await ensureStore();
    return s.listChecklist(spaceId, sourceInstance);
  };

  const updateChecklist = async (input: UpdateChecklistInput): Promise<UpdateChecklistReport> => {
    const s = await ensureStore();
    return applyChecklistUpdate({
      store: s,
      spaceId,
      sourceInstance: input.sourceInstance ?? defaultSourceInstance,
      update: input,
      replicateSelectedContent: options.replicateSelectedContent,
      now,
    });
  };

  const previewImport = async (directory?: string | null): Promise<MigrationImportPreview> => {
    const s = await ensureStore();
    return buildImportPreview({
      store: s,
      spaceId,
      config: options.config,
      usage: options.usage,
      directory,
    });
  };

  const runImport = async (input: RunImportInput): Promise<MigrationImportReport> => {
    const s = await ensureStore();
    return executeMigrationImport({
      context,
      store: s,
      spaceId,
      defaultSourceInstance,
      config: options.config,
      usage: options.usage,
      automation: options.automation,
      importKnowledge: options.importKnowledge,
      activeImports,
      request: input,
      now,
    });
  };

  const cancelImport = async (operationId: string): Promise<CancelImportResult> => {
    const s = await ensureStore();
    return cancelMigrationImport({
      store: s,
      spaceId,
      activeImports,
      operationId,
      now,
    });
  };

  const runPreflight = async (
    input?: { readonly service?: SwarmCutoverService; readonly sourceInstance?: string },
  ): Promise<PreflightReport> => {
    const s = await ensureStore();
    return runPreflightCheck({
      store: s,
      spaceId,
      sourceInstance: input?.sourceInstance ?? defaultSourceInstance,
      service: input?.service,
      catalog: options.catalog,
      config: options.config,
      usage: options.usage,
      pendingGuard: options.pendingGuard,
      now,
    });
  };

  const cutoverService = async (input: CutoverServiceInput): Promise<CutoverServiceResult> => {
    const s = await ensureStore();
    return executeServiceCutover({
      context,
      store: s,
      spaceId,
      defaultSourceInstance,
      catalog: options.catalog,
      config: options.config,
      usage: options.usage,
      pendingGuard: options.pendingGuard,
      serviceHooks: options.serviceHooks,
      request: input,
      now,
    });
  };

  const rollbackService = async (input: RollbackServiceInput): Promise<RollbackServiceResult> => {
    const s = await ensureStore();
    return executeServiceRollback({
      context,
      store: s,
      spaceId,
      defaultSourceInstance,
      serviceHooks: options.serviceHooks,
      request: input,
      now,
    });
  };

  const assertGenerationActive = async (
    service: SwarmCutoverService,
    generation: number,
  ): Promise<GenerationCheckResult> => {
    const s = await ensureStore();
    return checkGenerationActive(s, spaceId, service, generation);
  };

  const retireLegacyNetwork = async (input: RetireLegacyNetworkInput): Promise<RetireLegacyNetworkResult> => {
    const s = await ensureStore();
    return executeLegacyRetirement({
      context,
      store: s,
      spaceId,
      defaultSourceInstance,
      serviceHooks: options.serviceHooks,
      legacyNetworkControl: options.legacyNetworkControl,
      accounts: options.accounts,
      selfHostedDirectoryUrl: options.selfHostedDirectoryUrl,
      listVerifiedDevices: options.listVerifiedDevices,
      request: input,
      now,
    });
  };

  const verifyLegacyAuth = async (input: VerifyLegacyAuthInput): Promise<VerifyLegacyAuthResult> => {
    const s = await ensureStore();
    return evaluateLegacyAuth({
      context,
      store: s,
      spaceId,
      defaultSourceInstance,
      listVerifiedDevices: options.listVerifiedDevices,
      query: input,
    });
  };

  const exportAudit = async (sourceInstance = defaultSourceInstance): Promise<MigrationAuditExport> => {
    const s = await ensureStore();
    return buildAuditExport({
      store: s,
      spaceId,
      sourceInstance,
      now,
    });
  };

  const handle = async (request: Request, caller: Caller): Promise<Response> => {
    if (closed) {
      return noStoreJson({ code: 'closed', message: 'Migration feature is closed' }, 503);
    }

    const isSelfCaller =
      caller.principal.deviceId === self.deviceId &&
      caller.principal.instanceId === self.instanceId &&
      caller.principal.accountId === self.accountId &&
      caller.principal.networkId === self.networkId &&
      caller.principal.appId === self.appId &&
      caller.principal.issuerId === self.issuerId;

    if (!isSelfCaller) {
      return noStoreJson(
        { code: 'local_owner_required', message: 'Migration controls are restricted to the local owner' },
        403,
      );
    }

    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      return noStoreJson(
        { code: 'invalid_json', message: error instanceof Error ? error.message : 'Invalid JSON' },
        400,
      );
    }

    const spoofErr = detectIdentitySpoofing(body, caller.principal, spaceId);
    if (spoofErr) {
      return noStoreJson({ code: 'identity_spoofing_rejected', message: spoofErr }, 403);
    }

    const url = new URL(request.url, 'http://127.0.0.1');
    const prefix = '/api/yuri/swarm/migration';
    const rawPath = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
    if (rawPath !== prefix && !rawPath.startsWith(`${prefix}/`)) {
      return noStoreJson({ code: 'not_found', message: `Unknown migration route: ${rawPath}` }, 404);
    }
    const subpath = rawPath === prefix ? '/' : rawPath.slice(prefix.length);
    const method = request.method.toUpperCase();

    if (subpath === '/status' || subpath === '/') {
      if (method !== 'GET') return noStoreJson({ code: 'method_not_allowed' }, 405);
      const sourceInstance = url.searchParams.get('sourceInstance') || defaultSourceInstance;
      return noStoreJson(await getStatus(sourceInstance), 200);
    }

    if (subpath === '/gate') {
      if (method !== 'GET') return noStoreJson({ code: 'method_not_allowed' }, 405);
      await ensureStore();
      if (!options.runtimeGate) {
        return noStoreJson({ code: 'runtime_gate_unavailable' }, 503);
      }
      return noStoreJson(options.runtimeGate.snapshot(), 200);
    }

    if (subpath === '/inventory') {
      if (method !== 'POST') return noStoreJson({ code: 'method_not_allowed' }, 405);
      const scopes = Array.isArray(body.scopes)
        ? (body.scopes.filter((item): item is InventoryScope => typeof item === 'string') as InventoryScope[])
        : undefined;
      const sourceInstance = typeof body.sourceInstance === 'string' && body.sourceInstance.trim()
        ? body.sourceInstance.trim()
        : undefined;
      return noStoreJson(await runInventory({ scopes, sourceInstance }), 200);
    }

    if (subpath === '/enroll') {
      if (method !== 'POST') return noStoreJson({ code: 'method_not_allowed' }, 405);
      // Strip any client-supplied `verified` flag from entries — verification is strictly transport/Tandem owned!
      const entries = Array.isArray(body.entries)
        ? body.entries
            .filter(isRecord)
            .map((raw) => {
              const { verified: _ignored, ...rest } = raw;
              return rest as unknown as LegacyMigrationEntry;
            })
        : undefined;
      const sourceInstance = typeof body.sourceInstance === 'string' && body.sourceInstance.trim()
        ? body.sourceInstance.trim()
        : undefined;
      const retryFrozen = body.retryFrozen === true;
      return noStoreJson(await runEnroll({ entries, sourceInstance, retryFrozen }), 200);
    }

    if (subpath === '/mappings') {
      if (method !== 'GET') return noStoreJson({ code: 'method_not_allowed' }, 405);
      const rawStatus = url.searchParams.get('status') || undefined;
      const status =
        rawStatus === 'verified' || rawStatus === 'frozen' || rawStatus === 'unverified_readonly' || rawStatus === 'excluded'
          ? rawStatus
          : undefined;
      const sourceInstance = url.searchParams.get('sourceInstance') || defaultSourceInstance;
      return noStoreJson({ mappings: await listMappings({ status, sourceInstance }) }, 200);
    }

    if (subpath === '/baseline') {
      if (method !== 'POST') return noStoreJson({ code: 'method_not_allowed' }, 405);
      const sourceInstance = typeof body.sourceInstance === 'string' && body.sourceInstance.trim()
        ? body.sourceInstance.trim()
        : undefined;
      const pageLimit = typeof body.pageLimit === 'number' ? body.pageLimit : undefined;
      const maxPages = typeof body.maxPages === 'number' ? body.maxPages : undefined;
      const resume = typeof body.resume === 'boolean' ? body.resume : undefined;
      const resetCursor = body.resetCursor === true;
      const directories = Array.isArray(body.directories)
        ? body.directories.filter((d): d is string => typeof d === 'string')
        : undefined;
      return noStoreJson(
        await runBaseline({ sourceInstance, pageLimit, maxPages, resume, resetCursor, directories }),
        200,
      );
    }

    if (subpath === '/checklist') {
      const sourceInstance =
        (typeof body.sourceInstance === 'string' && body.sourceInstance.trim()) ||
        url.searchParams.get('sourceInstance') ||
        defaultSourceInstance;
      if (method === 'GET') {
        return noStoreJson({ checklist: await getChecklist(sourceInstance) }, 200);
      }
      if (method === 'POST') {
        const selections = Array.isArray(body.selections)
          ? (body.selections as ChecklistSelectionInput[])
          : [];
        const applySelectedContent = body.applySelectedContent === true;
        return noStoreJson(
          await updateChecklist({ sourceInstance, selections, applySelectedContent }),
          200,
        );
      }
      return noStoreJson({ code: 'method_not_allowed' }, 405);
    }

    if (subpath === '/import/preview') {
      if (method !== 'GET') return noStoreJson({ code: 'method_not_allowed' }, 405);
      const directory = url.searchParams.get('directory');
      return noStoreJson(await previewImport(directory), 200);
    }

    if (subpath === '/import') {
      if (method !== 'POST') return noStoreJson({ code: 'method_not_allowed' }, 405);
      const category = body.category;
      const operationId = typeof body.operationId === 'string' ? body.operationId.trim() : '';
      if (category !== 'config' && category !== 'knowledge' && category !== 'usage') {
        return noStoreJson({ code: 'validation_error', message: 'category must be config, knowledge, or usage' }, 400);
      }
      if (!operationId) {
        return noStoreJson({ code: 'validation_error', message: 'operationId is required' }, 400);
      }
      const report = await runImport({
        category,
        operationId,
        sourceInstance: typeof body.sourceInstance === 'string' ? body.sourceInstance : undefined,
        sourceId: typeof body.sourceId === 'string' ? body.sourceId : undefined,
        directory: typeof body.directory === 'string' ? body.directory : undefined,
        itemIds: Array.isArray(body.itemIds) ? body.itemIds.filter((x): x is string => typeof x === 'string') : undefined,
        watermark: isRecord(body.watermark) ? body.watermark : undefined,
        forgottenIds: Array.isArray(body.forgottenIds)
          ? body.forgottenIds.filter((x): x is string => typeof x === 'string')
          : undefined,
        knowledgeItems: Array.isArray(body.knowledgeItems)
          ? (body.knowledgeItems as RunImportInput['knowledgeItems'])
          : undefined,
        knowledgePayload: isRecord(body.knowledgePayload) ? body.knowledgePayload : undefined,
        cutoverTs: typeof body.cutoverTs === 'number' ? body.cutoverTs : undefined,
        usageRecords: Array.isArray(body.usageRecords)
          ? (body.usageRecords as RunImportInput['usageRecords'])
          : undefined,
        usageOpenCodeOptions: isRecord(body.usageOpenCodeOptions)
          ? (body.usageOpenCodeOptions as RunImportInput['usageOpenCodeOptions'])
          : undefined,
      });
      return noStoreJson(report, report.ok || report.status === 'cancelled' ? 200 : 400);
    }

    if (subpath === '/import/cancel') {
      if (method !== 'POST') return noStoreJson({ code: 'method_not_allowed' }, 405);
      const operationId = typeof body.operationId === 'string' ? body.operationId.trim() : '';
      if (!operationId) {
        return noStoreJson({ code: 'validation_error', message: 'operationId is required' }, 400);
      }
      return noStoreJson(await cancelImport(operationId), 200);
    }

    if (subpath === '/preflight') {
      if (method !== 'GET') return noStoreJson({ code: 'method_not_allowed' }, 405);
      const rawSvc = url.searchParams.get('service') || undefined;
      const service =
        rawSvc && ALL_CUTOVER_SERVICES.includes(rawSvc as SwarmCutoverService)
          ? (rawSvc as SwarmCutoverService)
          : undefined;
      const sourceInstance = url.searchParams.get('sourceInstance') || defaultSourceInstance;
      return noStoreJson(await runPreflight({ service, sourceInstance }), 200);
    }

    if (subpath === '/cutover') {
      if (method !== 'POST') return noStoreJson({ code: 'method_not_allowed' }, 405);
      const service = body.service;
      if (typeof service !== 'string' || !ALL_CUTOVER_SERVICES.includes(service as SwarmCutoverService)) {
        return noStoreJson({ code: 'validation_error', message: 'Valid service name is required' }, 400);
      }
      const rawPhase = body.phase;
      const phase = rawPhase === 'read' || rawPhase === 'write' || rawPhase === 'both' ? rawPhase : 'both';
      const rawEntryMode = body.entryMode;
      const entryMode: MigrationEntryMode | undefined =
        rawEntryMode === 'official' || rawEntryMode === 'self_hosted' ? rawEntryMode : undefined;
      const result = await cutoverService({
        service: service as SwarmCutoverService,
        phase,
        ownerConfirmed: body.ownerConfirmed === true,
        caller: caller.principal,
        expectedGeneration: typeof body.expectedGeneration === 'number' ? body.expectedGeneration : undefined,
        entryMode,
        sourceInstance: typeof body.sourceInstance === 'string' ? body.sourceInstance : undefined,
      });
      if (result.ok) return noStoreJson(result, 200);
      const status =
        result.code === 'local_owner_required'
          ? 403
          : result.code === 'owner_confirmation_required'
            ? 400
            : result.code === 'service_hook_missing'
              ? 503
              : result.code === 'preflight_blocked' ||
                  result.code === 'pending_work_unresolved' ||
                  result.code === 'generation_conflict'
                ? 409
                : 500;
      return noStoreJson(result, status);
    }

    if (subpath === '/rollback') {
      if (method !== 'POST') return noStoreJson({ code: 'method_not_allowed' }, 405);
      const service = body.service;
      if (typeof service !== 'string' || !ALL_CUTOVER_SERVICES.includes(service as SwarmCutoverService)) {
        return noStoreJson({ code: 'validation_error', message: 'Valid service name is required' }, 400);
      }
      const result = await rollbackService({
        service: service as SwarmCutoverService,
        ownerConfirmed: body.ownerConfirmed === true,
        caller: caller.principal,
        expectedGeneration: typeof body.expectedGeneration === 'number' ? body.expectedGeneration : undefined,
        sourceInstance: typeof body.sourceInstance === 'string' ? body.sourceInstance : undefined,
      });
      if (result.ok) return noStoreJson(result, 200);
      const status =
        result.code === 'local_owner_required'
          ? 403
          : result.code === 'owner_confirmation_required'
            ? 400
            : result.code === 'service_hook_missing'
              ? 503
              : result.code === 'generation_conflict'
                ? 409
                : 500;
      return noStoreJson(result, status);
    }

    if (subpath === '/retire') {
      if (method !== 'POST') return noStoreJson({ code: 'method_not_allowed' }, 405);
      const entryModes = Array.isArray(body.entryModes)
        ? body.entryModes.filter(
            (m): m is MigrationEntryMode => m === 'official' || m === 'self_hosted',
          )
        : undefined;
      const targetClientIds = Array.isArray(body.targetClientIds)
        ? body.targetClientIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        : undefined;
      const result = await retireLegacyNetwork({
        ownerConfirmed: body.ownerConfirmed === true,
        caller: caller.principal,
        sourceInstance: typeof body.sourceInstance === 'string' ? body.sourceInstance : undefined,
        entryModes,
        targetClientIds,
        requireManualHostSwitch: typeof body.requireManualHostSwitch === 'boolean' ? body.requireManualHostSwitch : undefined,
      });
      if (result.ok) return noStoreJson(result, 200);
      const status =
        result.code === 'local_owner_required'
          ? 403
          : result.code === 'owner_confirmation_required'
            ? 400
            : result.code === 'legacy_network_control_missing' ||
                result.code === 'swarm_entry_verifier_missing' ||
                result.code === 'verified_devices_unavailable'
              ? 503
              : result.code === 'legacy_network_disable_failed'
                ? 500
                : 409;
      return noStoreJson(result, status);
    }

    if (subpath === '/verify-legacy-auth') {
      if (method !== 'POST') return noStoreJson({ code: 'method_not_allowed' }, 405);
      const result = await verifyLegacyAuth({
        legacyId: typeof body.legacyId === 'string' ? body.legacyId : undefined,
        clientId: typeof body.clientId === 'string' ? body.clientId : undefined,
        pairingId: typeof body.pairingId === 'string' ? body.pairingId : undefined,
        deviceId: typeof body.deviceId === 'string' ? body.deviceId : undefined,
      });
      return noStoreJson(result, result.allowed ? 200 : 403);
    }

    if (subpath === '/export') {
      if (method !== 'GET') return noStoreJson({ code: 'method_not_allowed' }, 405);
      const sourceInstance = url.searchParams.get('sourceInstance') || defaultSourceInstance;
      return noStoreJson(await exportAudit(sourceInstance), 200);
    }

    if (subpath === '/cleanup') {
      if (method !== 'POST') return noStoreJson({ code: 'method_not_allowed' }, 405);
      // Hard invariant: migration NEVER deletes original transcripts, legacy databases, native configs, or secrets/keys!
      return noStoreJson(
        {
          ok: false,
          code: 'legacy_data_deletion_forbidden',
          message:
            'Migration never deletes original transcripts, legacy databases, native configs, or secrets/keys. Separate manual cleanup confirmation outside migration is required.',
          oldDataPreserved: true,
          secretsPreserved: true,
        },
        403,
      );
    }

    return noStoreJson({ code: 'not_found', message: `Unknown migration route: ${subpath}` }, 404);
  };

  return {
    spaceId,
    sourceInstance: defaultSourceInstance,
    async ready() {
      await ensureStore();
    },
    getStatus,
    runInventory,
    runEnroll,
    listMappings,
    runBaseline,
    getChecklist,
    updateChecklist,
    previewImport,
    runImport,
    cancelImport,
    runPreflight,
    cutoverService,
    rollbackService,
    assertGenerationActive,
    retireLegacyNetwork,
    verifyLegacyAuth,
    exportAudit,
    handle,
    async close() {
      if (closed) return;
      closed = true;
      for (const ctrl of activeImports.values()) {
        ctrl.abort('feature_closed');
      }
      activeImports.clear();
      const opened = store ?? (await initPromise.catch(() => null));
      store = null;
      opened?.close();
    },
  };
}

export class SwarmMigration extends EffectContext.Service<SwarmMigration, MigrationFeature>()(
  '@yuriai/gateway/SwarmMigration',
) {}

export function createMigrationScoped(
  context: Context,
  options?: MigrationOptions,
): Effect.Effect<MigrationFeature, Error, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        const feature = createMigration(context, options);
        await feature.ready();
        return feature;
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
    (feature) => Effect.promise(async () => feature.close()),
  );
}

export function SwarmMigrationLayer(
  context: Context,
  options?: MigrationOptions,
): Layer.Layer<SwarmMigration, Error> {
  return Layer.effect(SwarmMigration, createMigrationScoped(context, options));
}
