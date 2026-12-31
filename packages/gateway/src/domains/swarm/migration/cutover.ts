import type { Context, Identity } from '../contracts.ts';
import { computeDigest, type MigrationStore } from './store.ts';
import type {
  CutoverServiceInput,
  CutoverServiceResult,
  GenerationCheckResult,
  LegacyNetworkControl,
  LegacyPendingCommandInfo,
  LegacyPendingTaskInfo,
  MigrationAccountsPort,
  MigrationAuditExport,
  MigrationCatalogPort,
  MigrationConfigPort,
  MigrationEntryMode,
  MigrationPendingGuard,
  MigrationUsagePort,
  PreflightBlocker,
  PreflightReport,
  RetireLegacyNetworkInput,
  RetireLegacyNetworkResult,
  RollbackServiceInput,
  RollbackServiceResult,
  ServiceCutoverHooks,
  ServiceCutoverState,
  ServiceHookContext,
  SwarmCutoverService,
  UnupgradedDeviceNotice,
  VerifyLegacyAuthInput,
  VerifyLegacyAuthResult,
} from './types.ts';

function isSameOwnerIdentity(caller: Identity, self: Identity): boolean {
  return (
    caller.issuerId === self.issuerId &&
    caller.accountId === self.accountId &&
    caller.networkId === self.networkId &&
    caller.appId === self.appId &&
    caller.deviceId === self.deviceId &&
    caller.instanceId === self.instanceId
  );
}

function isUnresolvedCommand(cmd: LegacyPendingCommandInfo): boolean {
  return cmd.status === 'pending' || cmd.status === 'unknown';
}

function isUnresolvedTask(task: LegacyPendingTaskInfo): boolean {
  return task.state === 'pending' || task.state === 'running' || task.state === 'needs_review' || task.state === 'unknown';
}

async function inspectPendingWork(input: {
  readonly catalog?: MigrationCatalogPort;
  readonly pendingGuard?: MigrationPendingGuard;
}): Promise<{
  readonly pendingCommands: readonly LegacyPendingCommandInfo[];
  readonly pendingTasks: readonly LegacyPendingTaskInfo[];
  readonly catalogUnknownReceipts: number;
}> {
  let catalogUnknownReceipts = 0;
  if (input.catalog?.reconcilePendingReceipts) {
    const rec = await input.catalog.reconcilePendingReceipts();
    catalogUnknownReceipts = rec.unknown;
  }

  const rawCommands = input.pendingGuard?.inspectLegacyCommands
    ? await input.pendingGuard.inspectLegacyCommands()
    : [];
  const rawTasks = input.pendingGuard?.inspectPendingTasks
    ? await input.pendingGuard.inspectPendingTasks()
    : [];

  return {
    pendingCommands: rawCommands.filter(isUnresolvedCommand),
    pendingTasks: rawTasks.filter(isUnresolvedTask),
    catalogUnknownReceipts,
  };
}

export async function runPreflightCheck(input: {
  readonly store: MigrationStore;
  readonly spaceId: string;
  readonly sourceInstance: string;
  readonly service?: SwarmCutoverService;
  readonly catalog?: MigrationCatalogPort;
  readonly config?: MigrationConfigPort;
  readonly usage?: MigrationUsagePort;
  readonly pendingGuard?: MigrationPendingGuard;
  readonly now: () => number;
}): Promise<PreflightReport> {
  const { store, spaceId, sourceInstance, service, catalog, config, usage, pendingGuard, now } = input;
  const ts = now();
  const blockers: PreflightBlocker[] = [];
  const warnings: PreflightBlocker[] = [];

  const inv = store.loadInventorySnapshot(spaceId, sourceInstance);
  if (inv && inv.failedSources.length > 0) {
    blockers.push({
      code: 'inventory_incomplete',
      message: `Inventory has ${inv.failedSources.length} failed source(s)`,
      details: { failedScopes: inv.failedSources.map((f) => f.scope) },
    });
  }

  const mappings = store.listMappings(spaceId, { sourceInstance });
  const verifiedMappings = mappings.filter((m) => m.status === 'verified');
  const frozenMappings = mappings.filter((m) => m.status === 'frozen' || m.status === 'unverified_readonly');
  if (frozenMappings.length > 0) {
    warnings.push({
      code: 'frozen_mappings_present',
      message: `${frozenMappings.length} mapping(s) are frozen or unverified read-only`,
      details: { count: frozenMappings.length },
    });
  }

  const baseline = store.loadBaselineState(spaceId, sourceInstance);
  if (baseline) {
    if (!baseline.complete || baseline.missingPages.length > 0 || baseline.incompletePartitions.length > 0) {
      blockers.push({
        code: 'baseline_incomplete',
        message: 'Baseline pagination reconciliation is incomplete',
        details: {
          missingPages: baseline.missingPages.length,
          incompletePartitions: baseline.incompletePartitions,
        },
      });
    }
    if (baseline.mismatches.length > 0) {
      warnings.push({
        code: 'baseline_mismatches_present',
        message: `${baseline.mismatches.length} baseline mismatch(es) recorded for review`,
        details: { count: baseline.mismatches.length },
      });
    }
  }

  const configConflicts = config?.listConflicts ? config.listConflicts().length : 0;
  if (configConflicts > 0 && (!service || service === 'config' || service === 'provider')) {
    blockers.push({
      code: 'config_conflicts_unresolved',
      message: `${configConflicts} shared config conflict(s) must be resolved before cutover`,
      details: { configConflicts },
    });
  }

  const usagePendingReconciliation = usage?.listReconciliation ? usage.listReconciliation().length : 0;
  if (usagePendingReconciliation > 0) {
    warnings.push({
      code: 'usage_reconciliation_pending',
      message: `${usagePendingReconciliation} usage reconciliation item(s) pending review`,
      details: { usagePendingReconciliation },
    });
  }

  const pending = await inspectPendingWork({ catalog, pendingGuard });
  if (pending.pendingCommands.length > 0 || pending.catalogUnknownReceipts > 0) {
    blockers.push({
      code: 'pending_commands_unresolved',
      message: 'Unresolved or unknown command receipts must be reconciled before write cutover',
      details: {
        legacyPendingCount: pending.pendingCommands.length,
        catalogUnknownReceipts: pending.catalogUnknownReceipts,
      },
    });
  }
  if (pending.pendingTasks.length > 0) {
    blockers.push({
      code: 'pending_tasks_unresolved',
      message: 'In-flight or unresolved background tasks must settle before write cutover',
      details: { pendingTaskCount: pending.pendingTasks.length },
    });
  }

  return {
    spaceId,
    sourceInstance,
    ...(service ? { service } : {}),
    ready: blockers.length === 0,
    blockers,
    warnings,
    counts: {
      migratedMappings: mappings.length,
      verifiedMappings: verifiedMappings.length,
      frozenMappings: frozenMappings.length,
      baselineItemsVerified: baseline?.itemsVerified ?? 0,
      baselineMismatches: baseline?.mismatches.length ?? 0,
      configConflicts,
      usagePendingReconciliation,
    },
    unmapped: frozenMappings.map((m) => ({
      legacyHubId: m.legacyHubId,
      legacyHostId: m.legacyHostId,
      legacyResourceId: m.legacyResourceId,
      resourceKind: m.resourceKind,
      status: m.status,
      ...(m.reason ? { reason: m.reason } : {}),
    })),
    pendingCommands: pending.pendingCommands,
    pendingTasks: pending.pendingTasks,
    checkedAt: ts,
  };
}

export async function executeServiceCutover(input: {
  readonly context: Context;
  readonly store: MigrationStore;
  readonly spaceId: string;
  readonly defaultSourceInstance: string;
  readonly catalog?: MigrationCatalogPort;
  readonly config?: MigrationConfigPort;
  readonly usage?: MigrationUsagePort;
  readonly pendingGuard?: MigrationPendingGuard;
  readonly serviceHooks?: ServiceCutoverHooks;
  readonly request: CutoverServiceInput;
  readonly now: () => number;
}): Promise<CutoverServiceResult> {
  const {
    context,
    store,
    spaceId,
    defaultSourceInstance,
    catalog,
    config,
    usage,
    pendingGuard,
    serviceHooks,
    request,
    now,
  } = input;

  const self = context.network.self;
  const sourceInstance = request.sourceInstance ?? defaultSourceInstance;
  const current = store.getCutoverState(spaceId, request.service);

  // Strict local-owner enforcement even for programmatic invocations
  if (!isSameOwnerIdentity(request.caller, self)) {
    return {
      ok: false,
      code: 'local_owner_required',
      message: 'Service cutover must be triggered by the local owner',
      state: current,
    };
  }

  if (request.ownerConfirmed !== true) {
    return {
      ok: false,
      code: 'owner_confirmation_required',
      message: 'Explicit ownerConfirmed: true is required to trigger service cutover',
      state: current,
    };
  }

  if (
    request.expectedGeneration !== undefined &&
    request.expectedGeneration !== current.confirmedGeneration
  ) {
    return {
      ok: false,
      code: 'generation_conflict',
      message: `Expected generation ${request.expectedGeneration}, but current confirmed generation is ${current.confirmedGeneration}`,
      state: current,
    };
  }

  const phase = request.phase ?? 'both';
  const entryMode: MigrationEntryMode =
    request.entryMode ?? (current.entryMode !== 'unknown' ? current.entryMode : 'official');
  const hookCtx: ServiceHookContext = {
    spaceId,
    sourceInstance,
    owner: request.caller,
    entryMode,
  };

  let state: ServiceCutoverState = {
    ...current,
    entryMode,
    ownerDeviceId: self.deviceId,
    ownerInstanceId: self.instanceId,
  };

  // Fail closed when required cutover execution hooks are missing — never report cutover success without executing!
  if ((phase === 'read' || phase === 'both') && state.readPath !== 'swarm' && !serviceHooks?.switchReadPath) {
    return {
      ok: false,
      code: 'service_hook_missing',
      message: `serviceHooks.switchReadPath is required to switch '${request.service}' read path`,
      state,
    };
  }
  if (
    (phase === 'write' || phase === 'both') &&
    state.writePath !== 'swarm' &&
    (!serviceHooks?.freezeLegacyIngress || !serviceHooks?.activateSwarmIngress)
  ) {
    return {
      ok: false,
      code: 'service_hook_missing',
      message: `serviceHooks.freezeLegacyIngress and activateSwarmIngress are required to switch '${request.service}' write path`,
      state,
    };
  }

  // Run preflight BEFORE mutating read/write paths when write cutover is requested!
  const preflight =
    phase === 'write' || phase === 'both'
      ? await runPreflightCheck({
          store,
          spaceId,
          sourceInstance,
          service: request.service,
          catalog,
          config,
          usage,
          pendingGuard,
          now,
        })
      : undefined;

  if (preflight && !preflight.ready) {
    return {
      ok: false,
      code: 'preflight_blocked',
      message: `Preflight failed with ${preflight.blockers.length} blocker(s)`,
      state,
      preflight,
    };
  }

  // Phase 1: Read-path cutover (non-destructive, can precede write-path cutover)
  if (phase === 'read' || phase === 'both') {
    if (state.readPath !== 'swarm') {
      await serviceHooks?.switchReadPath?.(request.service, 'swarm', hookCtx);
      state = {
        ...state,
        readPath: 'swarm',
        lastError: undefined,
        updatedAt: now(),
      };
      store.saveCutoverState(state);
    }
    if (phase === 'read') {
      const prevProg = store.getProgress(spaceId, sourceInstance, 'cutover');
      store.saveProgress({
        spaceId,
        sourceInstance,
        step: 'cutover',
        status: 'in_progress',
        cursor: `${request.service}:read`,
        generation: Math.max(prevProg.generation, state.confirmedGeneration),
        summary: { service: request.service, phase: 'read', readPath: state.readPath, writePath: state.writePath },
        updatedAt: now(),
      });
      return { ok: true, state };
    }
  }

  // Phase 2: Write-path cutover — strictly single-writer: preflight -> freeze -> reconcile -> bump generation -> activate
  // If already activated at Swarm, idempotently return active state without double-activating
  if (state.writePath === 'swarm') {
    return { ok: true, state, preflight };
  }

  // Step A: Freeze legacy ingress (skipped if resuming from persisted 'frozen' state after a crash!)
  if (state.writePath === 'legacy') {
    await serviceHooks?.freezeLegacyIngress?.(request.service, hookCtx);
    const frozenAt = now();
    state = {
      ...state,
      writePath: 'frozen',
      frozenAt,
      lastError: undefined,
      updatedAt: frozenAt,
    };
    store.saveCutoverState(state);

    // Step B: Re-verify pending receipts & tasks AFTER legacy ingress is frozen!
    const postFreezePending = await inspectPendingWork({ catalog, pendingGuard });
    if (
      postFreezePending.pendingCommands.length > 0 ||
      postFreezePending.catalogUnknownReceipts > 0 ||
      postFreezePending.pendingTasks.length > 0
    ) {
      state = {
        ...state,
        lastError: 'pending_work_unresolved_after_freeze',
        updatedAt: now(),
      };
      store.saveCutoverState(state);
      return {
        ok: false,
        code: 'pending_work_unresolved',
        message: 'Pending commands or tasks remain unresolved after freezing legacy ingress',
        state,
        preflight,
      };
    }

    // Step C: Mint & persist monotonically increasing generation BEFORE enabling Swarm writer
    const nextGen = Math.max(store.getGlobalGeneration(spaceId), state.confirmedGeneration) + 1;
    store.setGlobalGeneration(spaceId, nextGen);
    state = {
      ...state,
      confirmedGeneration: nextGen,
      updatedAt: now(),
    };
    store.saveCutoverState(state);
  } else {
    // Resuming from persisted 'frozen' state after crash: ensure confirmedGeneration exists
    if (state.confirmedGeneration <= 0) {
      const nextGen = store.getGlobalGeneration(spaceId) + 1;
      store.setGlobalGeneration(spaceId, nextGen);
      state = {
        ...state,
        confirmedGeneration: nextGen,
        updatedAt: now(),
      };
      store.saveCutoverState(state);
    }
  }

  // Step D: Activate Swarm ingress at confirmedGeneration (never unfreeze legacy on error!)
  try {
    await serviceHooks?.activateSwarmIngress?.(request.service, state.confirmedGeneration, hookCtx);
  } catch (error) {
    const errMsg = error instanceof Error ? error.message.slice(0, 200) : 'activate_swarm_failed';
    state = {
      ...state,
      writePath: 'frozen',
      lastError: errMsg,
      updatedAt: now(),
    };
    store.saveCutoverState(state);
    store.saveProgress({
      spaceId,
      sourceInstance,
      step: 'cutover',
      status: 'partial',
      cursor: `${request.service}:frozen:g${state.confirmedGeneration}`,
      generation: state.confirmedGeneration,
      error: errMsg,
      summary: { service: request.service, writePath: 'frozen', confirmedGeneration: state.confirmedGeneration },
      updatedAt: state.updatedAt,
    });
    return {
      ok: false,
      code: 'activation_failed',
      message: errMsg,
      state,
      preflight,
    };
  }

  const activatedAt = now();
  state = {
    ...state,
    writePath: 'swarm',
    activatedAt,
    lastError: undefined,
    updatedAt: activatedAt,
  };
  store.saveCutoverState(state);

  const allStates = store.listCutoverStates(spaceId);
  store.saveProgress({
    spaceId,
    sourceInstance,
    step: 'cutover',
    status: 'completed',
    cursor: `${request.service}:swarm:g${state.confirmedGeneration}`,
    generation: state.confirmedGeneration,
    digest: computeDigest(allStates.map((s) => `${s.service}:${s.readPath}:${s.writePath}:${s.confirmedGeneration}`)),
    summary: {
      activeServices: allStates.filter((s) => s.writePath === 'swarm').map((s) => s.service),
      confirmedGeneration: state.confirmedGeneration,
      entryMode,
    },
    updatedAt: activatedAt,
  });

  return {
    ok: true,
    state,
    preflight,
  };
}

export async function executeServiceRollback(input: {
  readonly context: Context;
  readonly store: MigrationStore;
  readonly spaceId: string;
  readonly defaultSourceInstance: string;
  readonly serviceHooks?: ServiceCutoverHooks;
  readonly request: RollbackServiceInput;
  readonly now: () => number;
}): Promise<RollbackServiceResult> {
  const { context, store, spaceId, defaultSourceInstance, serviceHooks, request, now } = input;
  const self = context.network.self;
  const sourceInstance = request.sourceInstance ?? defaultSourceInstance;
  const current = store.getCutoverState(spaceId, request.service);

  if (!isSameOwnerIdentity(request.caller, self)) {
    return {
      ok: false,
      code: 'local_owner_required',
      message: 'Service rollback must be triggered by the local owner',
      state: current,
    };
  }
  if (request.ownerConfirmed !== true) {
    return {
      ok: false,
      code: 'owner_confirmation_required',
      message: 'Explicit ownerConfirmed: true is required to rollback service cutover',
      state: current,
    };
  }
  if (
    request.expectedGeneration !== undefined &&
    request.expectedGeneration !== current.confirmedGeneration
  ) {
    return {
      ok: false,
      code: 'generation_conflict',
      message: `Expected generation ${request.expectedGeneration}, but current confirmed generation is ${current.confirmedGeneration}`,
      state: current,
    };
  }

  if (current.readPath === 'legacy' && current.writePath === 'legacy') {
    return { ok: true, state: current };
  }

  // Fail closed when real rollback hooks are missing — never claim rollback succeeded without executing!
  if (current.writePath === 'swarm' && (!serviceHooks?.rollbackSwarmIngress || !serviceHooks?.restoreLegacyIngress)) {
    return {
      ok: false,
      code: 'service_hook_missing',
      message: `serviceHooks.rollbackSwarmIngress and restoreLegacyIngress are required to rollback active Swarm service '${request.service}'`,
      state: current,
    };
  }
  if (current.writePath === 'frozen' && !serviceHooks?.restoreLegacyIngress) {
    return {
      ok: false,
      code: 'service_hook_missing',
      message: `serviceHooks.restoreLegacyIngress is required to unfreeze legacy ingress for '${request.service}'`,
      state: current,
    };
  }
  if (current.readPath === 'swarm' && !serviceHooks?.switchReadPath) {
    return {
      ok: false,
      code: 'service_hook_missing',
      message: `serviceHooks.switchReadPath is required to restore legacy read path for '${request.service}'`,
      state: current,
    };
  }

  const hookCtx: ServiceHookContext = {
    spaceId,
    sourceInstance,
    owner: request.caller,
    entryMode: current.entryMode,
  };

  let state: ServiceCutoverState = { ...current };

  // 1) Stop Swarm writer first (if active) so two writers NEVER run concurrently!
  if (state.writePath === 'swarm') {
    await serviceHooks!.rollbackSwarmIngress!(request.service, state.confirmedGeneration, hookCtx);
    const fencedGen = Math.max(store.getGlobalGeneration(spaceId), state.confirmedGeneration) + 1;
    store.setGlobalGeneration(spaceId, fencedGen);
    state = {
      ...state,
      writePath: 'frozen',
      confirmedGeneration: fencedGen,
      updatedAt: now(),
    };
    store.saveCutoverState(state);
  } else if (state.writePath === 'frozen') {
    const fencedGen = Math.max(store.getGlobalGeneration(spaceId), state.confirmedGeneration) + 1;
    store.setGlobalGeneration(spaceId, fencedGen);
    state = {
      ...state,
      confirmedGeneration: fencedGen,
      updatedAt: now(),
    };
    store.saveCutoverState(state);
  }

  // 2) Restore legacy ingress after Swarm writer is stopped & fenced
  if (state.writePath === 'frozen') {
    await serviceHooks!.restoreLegacyIngress!(request.service, hookCtx);
    state = {
      ...state,
      writePath: 'legacy',
      lastError: undefined,
      updatedAt: now(),
    };
    store.saveCutoverState(state);
  }

  // 3) Restore legacy read path if switched
  if (state.readPath === 'swarm') {
    await serviceHooks!.switchReadPath!(request.service, 'legacy', hookCtx);
    state = {
      ...state,
      readPath: 'legacy',
      lastError: undefined,
      updatedAt: now(),
    };
    store.saveCutoverState(state);
  }

  const ts = now();
  store.saveProgress({
    spaceId,
    sourceInstance,
    step: 'cutover',
    status: 'partial',
    cursor: `${request.service}:rolled_back:g${state.confirmedGeneration}`,
    generation: state.confirmedGeneration,
    summary: {
      service: request.service,
      rolledBack: true,
      readPath: state.readPath,
      writePath: state.writePath,
      fencedGeneration: state.confirmedGeneration,
    },
    updatedAt: ts,
  });

  return { ok: true, state };
}

export function checkGenerationActive(
  store: MigrationStore,
  spaceId: string,
  service: SwarmCutoverService,
  generation: number,
): GenerationCheckResult {
  const state = store.getCutoverState(spaceId, service);
  if (state.writePath !== 'swarm' || state.confirmedGeneration <= 0) {
    return {
      ok: false,
      code: 'not_activated',
      currentGeneration: state.confirmedGeneration,
      writePath: state.writePath,
    };
  }
  if (generation < state.confirmedGeneration) {
    return {
      ok: false,
      code: 'stale_generation',
      currentGeneration: state.confirmedGeneration,
      writePath: state.writePath,
    };
  }
  return {
    ok: true,
    currentGeneration: state.confirmedGeneration,
    writePath: state.writePath,
  };
}

export async function executeLegacyRetirement(input: {
  readonly context: Context;
  readonly store: MigrationStore;
  readonly spaceId: string;
  readonly defaultSourceInstance: string;
  readonly serviceHooks?: ServiceCutoverHooks;
  readonly legacyNetworkControl?: LegacyNetworkControl;
  readonly accounts?: MigrationAccountsPort;
  readonly selfHostedDirectoryUrl?: string;
  readonly listVerifiedDevices?: () => Promise<
    readonly { readonly deviceId: string; readonly name?: string; readonly instanceId?: string; readonly online?: boolean; readonly pending?: boolean }[]
  >;
  readonly request: RetireLegacyNetworkInput;
  readonly now: () => number;
}): Promise<RetireLegacyNetworkResult> {
  const {
    context,
    store,
    spaceId,
    defaultSourceInstance,
    serviceHooks,
    legacyNetworkControl,
    accounts,
    selfHostedDirectoryUrl,
    listVerifiedDevices,
    request,
    now,
  } = input;

  const self = context.network.self;
  const sourceInstance = request.sourceInstance ?? defaultSourceInstance;
  const ts = now();

  const emptyFailure = (code: string, message: string): RetireLegacyNetworkResult => ({
    ok: false,
    code,
    message,
    cancelledPairingIds: [],
    revokedClientIds: [],
    legacyRelayDisabled: false,
    manualHostSwitchDisabled: false,
    preservePush: true,
    preserveBackups: true,
    verifiedEntryModes: [],
    unupgradedDevices: [],
    dataRetention: { legacyDataDeleted: false, secretsDeleted: false },
    retiredAt: ts,
  });

  if (!isSameOwnerIdentity(request.caller, self)) {
    return emptyFailure('local_owner_required', 'Legacy network retirement must be triggered by the local owner');
  }
  if (request.ownerConfirmed !== true) {
    return emptyFailure('owner_confirmation_required', 'Explicit ownerConfirmed: true is required to retire legacy network');
  }

  const requireManualHostSwitch = request.requireManualHostSwitch !== false;

  // Fail closed when real legacy network deactivation hooks are missing!
  if (
    !legacyNetworkControl?.cancelPendingPairings ||
    !legacyNetworkControl?.revokeLegacyClients ||
    !legacyNetworkControl?.disableLegacyRelay ||
    (requireManualHostSwitch && !legacyNetworkControl?.disableManualHostSwitch)
  ) {
    return emptyFailure(
      'legacy_network_control_missing',
      requireManualHostSwitch
        ? 'legacyNetworkControl hooks (cancelPendingPairings, revokeLegacyClients, disableLegacyRelay, disableManualHostSwitch) are required to retire the legacy network'
        : 'legacyNetworkControl hooks (cancelPendingPairings, revokeLegacyClients, disableLegacyRelay) are required to retire the legacy network',
    );
  }

  // Require at least one service to have ACTUALLY completed persisted Swarm cutover (no body bypass!).
  const cutoverStates = store.listCutoverStates(spaceId);
  const hasActivatedService = cutoverStates.some((s) => s.writePath === 'swarm');
  if (!hasActivatedService) {
    return emptyFailure('cutover_required', 'At least one service must complete Swarm cutover before retiring the legacy network');
  }

  const requestedModes: readonly MigrationEntryMode[] =
    request.entryModes && request.entryModes.length > 0 ? request.entryModes : ['official'];
  const verifiedEntryModes: MigrationEntryMode[] = [];

  if (!serviceHooks?.verifySwarmEntry && !accounts) {
    return emptyFailure(
      'swarm_entry_verifier_missing',
      'serviceHooks.verifySwarmEntry or accounts dependency is required to verify Swarm entry before retirement',
    );
  }

  // Always verify authoritative Tandem connection when accounts is present (never trust request body!)
  let liveAccountStatus: Awaited<ReturnType<MigrationAccountsPort['status']>> | null = null;
  if (accounts) {
    liveAccountStatus = await accounts.status();
    if (
      !liveAccountStatus.available ||
      !liveAccountStatus.connected ||
      liveAccountStatus.reason === 'offline_direct' ||
      !liveAccountStatus.self ||
      liveAccountStatus.self.deviceId !== self.deviceId ||
      liveAccountStatus.self.instanceId !== self.instanceId
    ) {
      return emptyFailure(
        'swarm_entry_unverified',
        `Tandem account connectivity check failed: ${liveAccountStatus.reason ?? 'tandem_not_connected'}`,
      );
    }
  }

  for (const mode of requestedModes) {
    if (serviceHooks?.verifySwarmEntry) {
      const check = await serviceHooks.verifySwarmEntry(mode, {
        spaceId,
        sourceInstance,
        owner: request.caller,
        entryMode: mode,
      });
      if (!check.ok) {
        return emptyFailure(
          'swarm_entry_unverified',
          `Swarm entry (${mode}) verification failed: ${check.reason ?? 'unavailable'}`,
        );
      }
    } else if (mode === 'self_hosted') {
      const customUrl = (selfHostedDirectoryUrl ?? '').trim();
      if (!customUrl) {
        return emptyFailure(
          'swarm_entry_unverified',
          'Swarm entry (self_hosted) is not configured (missing selfHostedDirectoryUrl)',
        );
      }
    }
    verifiedEntryModes.push(mode);
  }

  // Fail closed if authoritative verified device directory cannot be read — never revoke blindly!
  let verifiedDevices: readonly { readonly deviceId: string; readonly name?: string; readonly instanceId?: string; readonly online?: boolean; readonly pending?: boolean }[];
  try {
    verifiedDevices = listVerifiedDevices
      ? await listVerifiedDevices()
      : liveAccountStatus
        ? liveAccountStatus.devices
        : [];
  } catch (error) {
    return emptyFailure(
      'verified_devices_unavailable',
      error instanceof Error ? error.message.slice(0, 200) : 'Verified device directory unavailable',
    );
  }

  // Snapshot legacy pairings/clients BEFORE revoking to identify unupgraded devices accurately!
  const legacyPairings = legacyNetworkControl.listLegacyPairings
    ? await legacyNetworkControl.listLegacyPairings()
    : [];
  const verifiedDeviceIds = new Set<string>([
    self.deviceId,
    ...verifiedDevices.filter((d) => !d.pending).map((d) => d.deviceId),
  ]);
  const verifiedDeviceNames = new Set<string>(
    verifiedDevices
      .filter((d) => !d.pending && typeof d.name === 'string' && d.name.trim())
      .map((d) => d.name!.trim()),
  );

  const unupgradedDevices: UnupgradedDeviceNotice[] = [];
  for (const p of legacyPairings) {
    if (!p.clientId || p.active === false) continue;
    const matchedById = verifiedDeviceIds.has(p.clientId);
    const matchedByName = Boolean(p.deviceName && verifiedDeviceNames.has(p.deviceName.trim()));
    if (!matchedById && !matchedByName) {
      unupgradedDevices.push({
        id: p.clientId,
        ...(p.label || p.deviceName ? { label: p.deviceName ?? p.label } : {}),
        status: 'upgrade_required',
        authorized: false,
        reason: 'Legacy paired client has not upgraded and enrolled via Tandem membership',
      });
    }
  }

  // 1) Cancel pending legacy pairings
  const cancelRes = await legacyNetworkControl.cancelPendingPairings();
  for (const id of cancelRes.cancelledIds) {
    store.recordRetiredAuth({
      spaceId,
      kind: 'pairing',
      legacyId: id,
      reason: 'legacy_network_retired',
      revokedAt: ts,
    });
  }

  // 2) Revoke legacy paired/relay clients (never delete original data/keys, never touch non-relay desktop/SSH clients!)
  const revokeRes = await legacyNetworkControl.revokeLegacyClients(request.targetClientIds);
  for (const id of revokeRes.revokedIds) {
    const meta = legacyPairings.find((p) => p.clientId === id);
    store.recordRetiredAuth({
      spaceId,
      kind: 'client',
      legacyId: id,
      label: meta?.deviceName ?? meta?.label,
      reason: 'legacy_network_retired',
      revokedAt: ts,
    });
  }

  // 3) Disable legacy Private Relay data channel while preserving independent Push!
  const relayRes = await legacyNetworkControl.disableLegacyRelay();
  if (!relayRes.disabled) {
    return emptyFailure('legacy_network_disable_failed', 'Failed to disable legacy Private Relay host');
  }
  store.recordRetiredAuth({
    spaceId,
    kind: 'relay',
    legacyId: `relay:${sourceInstance}`,
    reason: 'legacy_relay_disabled',
    revokedAt: ts,
  });

  // 4) Disable manual Host switch entry ONLY when a real hook is wired (never fake manualHostSwitchDisabled: true!)
  let manualHostSwitchDisabled = false;
  if (legacyNetworkControl.disableManualHostSwitch) {
    const manualRes = await legacyNetworkControl.disableManualHostSwitch();
    if (!manualRes.disabled) {
      return emptyFailure('legacy_network_disable_failed', 'Failed to disable legacy manual Host switch');
    }
    manualHostSwitchDisabled = true;
    store.recordRetiredAuth({
      spaceId,
      kind: 'manual_host',
      legacyId: `manual_host:${sourceInstance}`,
      reason: 'manual_host_switch_disabled',
      revokedAt: ts,
    });
  }

  // 5) Mark legacy network retired in the runtime gate only after all prior steps succeeded
  await legacyNetworkControl.markLegacyNetworkRetired?.();

  const prevProg = store.getProgress(spaceId, sourceInstance, 'retire');
  const nextGen = Math.max(store.getGlobalGeneration(spaceId), prevProg.generation) + 1;
  store.setGlobalGeneration(spaceId, nextGen);

  store.saveProgress({
    spaceId,
    sourceInstance,
    step: 'retire',
    status: 'completed',
    cursor: null,
    generation: nextGen,
    digest: computeDigest({
      cancelledPairingIds: cancelRes.cancelledIds,
      revokedClientIds: revokeRes.revokedIds,
      verifiedEntryModes,
      legacyRelayDisabled: relayRes.disabled,
      manualHostSwitchDisabled,
    }),
    summary: {
      cancelledPairingCount: cancelRes.cancelledIds.length,
      revokedClientCount: revokeRes.revokedIds.length,
      unupgradedDeviceCount: unupgradedDevices.length,
      verifiedEntryModes,
      manualHostSwitchDisabled,
      preservePush: relayRes.preservePush !== false,
      preserveBackups: true,
    },
    updatedAt: ts,
  });

  return {
    ok: true,
    cancelledPairingIds: cancelRes.cancelledIds,
    revokedClientIds: revokeRes.revokedIds,
    legacyRelayDisabled: relayRes.disabled,
    manualHostSwitchDisabled,
    preservePush: relayRes.preservePush !== false,
    preserveBackups: true,
    verifiedEntryModes,
    unupgradedDevices,
    dataRetention: {
      legacyDataDeleted: false,
      secretsDeleted: false,
    },
    retiredAt: ts,
  };
}

export async function evaluateLegacyAuth(input: {
  readonly context: Context;
  readonly store: MigrationStore;
  readonly spaceId: string;
  readonly defaultSourceInstance: string;
  readonly listVerifiedDevices?: () => Promise<
    readonly { readonly deviceId: string; readonly name?: string; readonly instanceId?: string; readonly online?: boolean; readonly pending?: boolean }[]
  >;
  readonly query: VerifyLegacyAuthInput;
}): Promise<VerifyLegacyAuthResult> {
  const { context, store, spaceId, defaultSourceInstance, listVerifiedDevices, query } = input;

  // 1) Permanently block reactivation of any revoked legacy pairing/client/relay auth
  for (const id of [query.legacyId, query.clientId, query.pairingId]) {
    if (id && store.isLegacyAuthRevoked(spaceId, id)) {
      return {
        allowed: false,
        code: 'revoked_legacy_auth_blocked',
        reason: 'Revoked legacy authorization cannot be reactivated after retirement',
      };
    }
  }

  // 2) Verify device membership via Tandem — unupgraded devices are NEVER misclassified as authorized!
  if (query.deviceId) {
    const targetId = query.deviceId.trim();
    if (targetId === context.network.self.deviceId) {
      return { allowed: true };
    }
    const verifiedDevices = listVerifiedDevices ? await listVerifiedDevices() : [];
    const matched = verifiedDevices.some((d) => !d.pending && d.deviceId === targetId);
    if (matched) {
      return { allowed: true };
    }
    return {
      allowed: false,
      code: 'upgrade_required',
      reason: 'Device is not a verified Tandem member and must upgrade before access',
    };
  }

  // 3) If legacy network is retired, reject any unverified legacy client/pairing token
  const retireProg = store.getProgress(spaceId, defaultSourceInstance, 'retire');
  if (retireProg.status === 'completed' && (query.clientId || query.pairingId || query.legacyId)) {
    return {
      allowed: false,
      code: 'legacy_network_retired',
      reason: 'Legacy pairing network has been retired; use Tandem authentication',
    };
  }

  return {
    allowed: false,
    code: 'upgrade_required',
    reason: 'Verified Tandem device identity is required',
  };
}

export function buildAuditExport(input: {
  readonly store: MigrationStore;
  readonly spaceId: string;
  readonly sourceInstance: string;
  readonly now: () => number;
}): MigrationAuditExport {
  const { store, spaceId, sourceInstance, now } = input;
  const inv = store.loadInventorySnapshot(spaceId, sourceInstance);
  const mappings = store.listMappings(spaceId, { sourceInstance });

  return {
    version: 1,
    spaceId,
    sourceInstance,
    generation: store.getGlobalGeneration(spaceId),
    steps: store.getAllProgress(spaceId, sourceInstance),
    inventorySummary: inv
      ? {
          runtimeVersion: inv.runtimeVersion,
          digest: inv.digest,
          countsByScope: inv.countsByScope,
          complete: inv.complete,
        }
      : null,
    mappingsSummary: {
      total: mappings.length,
      verified: mappings.filter((m) => m.status === 'verified').length,
      frozen: mappings.filter((m) => m.status === 'frozen' || m.status === 'unverified_readonly').length,
    },
    cutoverStates: store.listCutoverStates(spaceId),
    checklist: store.listChecklist(spaceId, sourceInstance),
    retiredAuthCount: store.countRetiredAuth(spaceId),
    dataRetention: {
      legacyDataDeleted: false,
      secretsDeleted: false,
    },
    exportedAt: now(),
  };
}
