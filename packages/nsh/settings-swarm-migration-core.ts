import { text, type Row } from './model';
import { asRecord, settingsObject } from './settings-protocol';

export const SWARM_MIGRATION_STEPS = [
  'inventory',
  'enroll',
  'baseline',
  'import',
  'cutover',
  'retire',
] as const;

export type SwarmMigrationStep = (typeof SWARM_MIGRATION_STEPS)[number];

export type SwarmMigrationStepStatus =
  | 'not_started'
  | 'in_progress'
  | 'partial'
  | 'completed'
  | 'blocked'
  | 'failed';

export const SWARM_INVENTORY_SCOPES = [
  'instances',
  'tenants',
  'sshHosts',
  'pairings',
  'projects',
  'sessions',
  'pendingTasks',
  'pendingCommands',
] as const;

export type SwarmInventoryScope = (typeof SWARM_INVENTORY_SCOPES)[number];

export const SWARM_CUTOVER_SERVICES = [
  'catalog',
  'session',
  'config',
  'provider',
  'automation',
  'usage',
  'desktop',
] as const;

export type SwarmCutoverService = (typeof SWARM_CUTOVER_SERVICES)[number];

export type SwarmMigrationImportCategory = 'config' | 'knowledge' | 'usage';

export type SwarmMigrationEntryMode = 'official' | 'self_hosted' | 'unknown';

export type SwarmMigrationStepProgress = {
  readonly step: SwarmMigrationStep;
  readonly status: SwarmMigrationStepStatus;
  readonly cursor: string | null;
  readonly generation: number;
  readonly error?: string;
  readonly updatedAt: number;
};

export type SwarmInventoryFailure = {
  readonly scope: SwarmInventoryScope;
  readonly reason: string;
  readonly failedAt: number;
};

export type SwarmMigrationInventory = {
  readonly spaceId: string;
  readonly sourceInstance: string;
  readonly runtimeVersion: string;
  readonly digest: string;
  readonly countsByScope: Readonly<Record<SwarmInventoryScope, number>>;
  readonly failedSources: readonly SwarmInventoryFailure[];
  readonly complete: boolean;
  readonly capturedAt: number;
};

export type SwarmServiceCutoverState = {
  readonly service: SwarmCutoverService;
  readonly readPath: 'legacy' | 'swarm';
  readonly writePath: 'legacy' | 'frozen' | 'swarm';
  readonly confirmedGeneration: number;
  readonly entryMode: SwarmMigrationEntryMode;
  readonly lastError?: string;
  readonly updatedAt: number;
};

export type SwarmMigrationStatus = {
  readonly spaceId: string;
  readonly sourceInstance: string;
  readonly generation: number;
  readonly steps: Readonly<Record<SwarmMigrationStep, SwarmMigrationStepProgress>>;
  readonly inventory: SwarmMigrationInventory | null;
  readonly cutoverStates: readonly SwarmServiceCutoverState[];
  readonly retiredAuthCount: number;
  readonly dataRetention: {
    readonly legacyDataDeleted: boolean;
    readonly secretsDeleted: boolean;
  };
};

export type SwarmMigrationEnrollReport = {
  readonly verifiedCount: number;
  readonly deduplicatedCount: number;
  readonly frozenCount: number;
  readonly rejectedCount: number;
  readonly completedAt: number;
};

export type SwarmMigrationBaselineReport = {
  readonly primaryCommandWriter: 'legacy' | 'swarm';
  readonly caughtUpEvents: number;
  readonly pagesVerified: number;
  readonly itemsVerified: number;
  readonly complete: boolean;
  readonly missingPagesCount: number;
  readonly mismatchesCount: number;
  readonly copiedContentCount: number;
};

export type SwarmMigrationImportPreviewItem = {
  readonly id: string;
  readonly kind: string;
  readonly sourcePath: string;
  readonly strippedSecretFields: readonly string[];
};

export type SwarmMigrationImportPreview = {
  readonly config: {
    readonly sourceFiles: readonly string[];
    readonly items: readonly SwarmMigrationImportPreviewItem[];
  } | null;
  readonly usagePendingReconciliation: number;
  readonly usageLegacyComplete: boolean;
  readonly recordedForgottenBarriers: number;
};

export type SwarmMigrationImportReport = {
  readonly ok: boolean;
  readonly category: SwarmMigrationImportCategory;
  readonly operationId: string;
  readonly status: 'completed' | 'cancelled' | 'failed';
  readonly deduplicated: boolean;
  readonly importedCount: number;
  readonly skippedForgottenCount: number;
  readonly conflictCount: number;
  readonly error?: string;
};

export type SwarmMigrationPreflightBlocker = {
  readonly code: string;
  readonly message: string;
};

export type SwarmMigrationPreflight = {
  readonly service?: SwarmCutoverService;
  readonly ready: boolean;
  readonly blockers: readonly SwarmMigrationPreflightBlocker[];
  readonly warnings: readonly SwarmMigrationPreflightBlocker[];
  readonly pendingCommandsCount: number;
  readonly pendingTasksCount: number;
  readonly unmappedCount: number;
  readonly checkedAt: number;
};

export type SwarmMigrationCutoverResult = {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly state: SwarmServiceCutoverState;
  readonly preflight?: SwarmMigrationPreflight;
};

export type SwarmMigrationRetireResult = {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly cancelledPairingIds: readonly string[];
  readonly revokedClientIds: readonly string[];
  readonly legacyRelayDisabled: boolean;
  readonly manualHostSwitchDisabled: boolean;
  readonly preservePush: boolean;
  readonly preserveBackups: boolean;
  readonly verifiedEntryModes: readonly SwarmMigrationEntryMode[];
  readonly unupgradedDevices: readonly { readonly id: string; readonly label?: string; readonly reason: string }[];
  readonly dataRetention: {
    readonly legacyDataDeleted: boolean;
    readonly secretsDeleted: boolean;
  };
  readonly retiredAt: number;
};

const VALID_STEP_STATUS = new Set<string>([
  'not_started',
  'in_progress',
  'partial',
  'completed',
  'blocked',
  'failed',
]);

function optString(value: unknown): string | undefined {
  const s = text(value).trim();
  return s || undefined;
}

function optNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function rowArray(value: unknown): Row[] {
  return Array.isArray(value) ? value.map(asRecord) : [];
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) out.push(item.trim());
  }
  return out;
}

export function parseSwarmMigrationInventory(value: unknown): SwarmMigrationInventory | null {
  const raw = asRecord(value);
  if (!Object.keys(raw).length) return null;
  const countsRaw = asRecord(raw.countsByScope);
  const countsByScope = {} as Record<SwarmInventoryScope, number>;
  for (const scope of SWARM_INVENTORY_SCOPES) {
    countsByScope[scope] = Math.max(0, Math.floor(optNumber(countsRaw[scope]) ?? 0));
  }
  const failedSources: SwarmInventoryFailure[] = [];
  for (const item of rowArray(raw.failedSources)) {
    const scope = text(item.scope) as SwarmInventoryScope;
    if (!(SWARM_INVENTORY_SCOPES as readonly string[]).includes(scope)) continue;
    failedSources.push({
      scope,
      reason: optString(item.reason) ?? 'failed',
      failedAt: optNumber(item.failedAt) ?? 0,
    });
  }
  return {
    spaceId: text(raw.spaceId),
    sourceInstance: text(raw.sourceInstance),
    runtimeVersion: optString(raw.runtimeVersion) ?? 'unknown',
    digest: text(raw.digest),
    countsByScope,
    failedSources,
    complete: raw.complete === true && failedSources.length === 0,
    capturedAt: optNumber(raw.capturedAt) ?? 0,
  };
}

export function parseSwarmServiceCutoverState(value: unknown): SwarmServiceCutoverState | null {
  const raw = asRecord(value);
  const service = text(raw.service) as SwarmCutoverService;
  if (!(SWARM_CUTOVER_SERVICES as readonly string[]).includes(service)) return null;
  const readPath = raw.readPath === 'swarm' ? 'swarm' : 'legacy';
  const writePath =
    raw.writePath === 'swarm' || raw.writePath === 'frozen' ? raw.writePath : 'legacy';
  const entryMode: SwarmMigrationEntryMode =
    raw.entryMode === 'official' || raw.entryMode === 'self_hosted' ? raw.entryMode : 'unknown';
  return {
    service,
    readPath,
    writePath,
    confirmedGeneration: Math.max(0, Math.floor(optNumber(raw.confirmedGeneration) ?? 0)),
    entryMode,
    lastError: optString(raw.lastError),
    updatedAt: optNumber(raw.updatedAt) ?? 0,
  };
}

export function parseSwarmMigrationStatus(value: unknown): SwarmMigrationStatus {
  const raw = settingsObject(value);
  const stepsRaw = asRecord(raw.steps);
  const steps = {} as Record<SwarmMigrationStep, SwarmMigrationStepProgress>;
  for (const step of SWARM_MIGRATION_STEPS) {
    const entry = asRecord(stepsRaw[step]);
    const rawStatus = text(entry.status);
    const status: SwarmMigrationStepStatus = VALID_STEP_STATUS.has(rawStatus)
      ? (rawStatus as SwarmMigrationStepStatus)
      : 'not_started';
    steps[step] = {
      step,
      status,
      cursor: optString(entry.cursor) ?? null,
      generation: Math.max(0, Math.floor(optNumber(entry.generation) ?? 0)),
      error: optString(entry.error),
      updatedAt: optNumber(entry.updatedAt) ?? 0,
    };
  }
  const cutoverStates: SwarmServiceCutoverState[] = [];
  for (const item of rowArray(raw.cutoverStates)) {
    const parsed = parseSwarmServiceCutoverState(item);
    if (parsed) cutoverStates.push(parsed);
  }
  const retention = asRecord(raw.dataRetention);
  return {
    spaceId: text(raw.spaceId),
    sourceInstance: text(raw.sourceInstance),
    generation: Math.max(0, Math.floor(optNumber(raw.generation) ?? 0)),
    steps,
    inventory: parseSwarmMigrationInventory(raw.inventory),
    cutoverStates,
    retiredAuthCount: Math.max(0, Math.floor(optNumber(raw.retiredAuthCount) ?? 0)),
    dataRetention: {
      legacyDataDeleted: retention.legacyDataDeleted === true,
      secretsDeleted: retention.secretsDeleted === true,
    },
  };
}

export function parseSwarmMigrationEnrollReport(value: unknown): SwarmMigrationEnrollReport {
  const raw = settingsObject(value);
  return {
    verifiedCount: Math.max(0, Math.floor(optNumber(raw.verifiedCount) ?? 0)),
    deduplicatedCount: Math.max(0, Math.floor(optNumber(raw.deduplicatedCount) ?? 0)),
    frozenCount: Math.max(0, Math.floor(optNumber(raw.frozenCount) ?? 0)),
    rejectedCount: Math.max(0, Math.floor(optNumber(raw.rejectedCount) ?? 0)),
    completedAt: optNumber(raw.completedAt) ?? 0,
  };
}

export function parseSwarmMigrationBaselineReport(value: unknown): SwarmMigrationBaselineReport {
  const raw = settingsObject(value);
  const missingPages = Array.isArray(raw.missingPages) ? raw.missingPages.length : 0;
  const mismatches = Array.isArray(raw.mismatches) ? raw.mismatches.length : 0;
  return {
    primaryCommandWriter: raw.primaryCommandWriter === 'swarm' ? 'swarm' : 'legacy',
    caughtUpEvents: Math.max(0, Math.floor(optNumber(raw.caughtUpEvents) ?? 0)),
    pagesVerified: Math.max(0, Math.floor(optNumber(raw.pagesVerified) ?? 0)),
    itemsVerified: Math.max(0, Math.floor(optNumber(raw.itemsVerified) ?? 0)),
    complete: raw.complete === true && missingPages === 0,
    missingPagesCount: missingPages,
    mismatchesCount: mismatches,
    copiedContentCount: Math.max(0, Math.floor(optNumber(raw.copiedContentCount) ?? 0)),
  };
}

export function parseSwarmMigrationImportPreview(value: unknown): SwarmMigrationImportPreview {
  const raw = settingsObject(value);
  const cfg = asRecord(raw.config);
  const hasConfig = Object.keys(cfg).length > 0;
  const items: SwarmMigrationImportPreviewItem[] = [];
  if (hasConfig) {
    for (const item of rowArray(cfg.items)) {
      const id = optString(item.id);
      if (!id) continue;
      items.push({
        id,
        kind: optString(item.kind) ?? 'config',
        sourcePath: text(item.sourcePath),
        strippedSecretFields: stringList(item.strippedSecretFields),
      });
    }
  }
  return {
    config: hasConfig
      ? {
          sourceFiles: stringList(cfg.sourceFiles),
          items,
        }
      : null,
    usagePendingReconciliation: Math.max(0, Math.floor(optNumber(raw.usagePendingReconciliation) ?? 0)),
    usageLegacyComplete: raw.usageLegacyComplete === true,
    recordedForgottenBarriers: Math.max(0, Math.floor(optNumber(raw.recordedForgottenBarriers) ?? 0)),
  };
}

export function parseSwarmMigrationImportReport(value: unknown): SwarmMigrationImportReport {
  const raw = settingsObject(value);
  const cat = text(raw.category);
  const category: SwarmMigrationImportCategory =
    cat === 'knowledge' || cat === 'usage' ? cat : 'config';
  const status =
    raw.status === 'completed' || raw.status === 'cancelled' || raw.status === 'failed'
      ? raw.status
      : raw.ok === true
        ? 'completed'
        : 'failed';
  return {
    ok: raw.ok === true && status === 'completed',
    category,
    operationId: text(raw.operationId),
    status,
    deduplicated: raw.deduplicated === true,
    importedCount: Math.max(0, Math.floor(optNumber(raw.importedCount) ?? 0)),
    skippedForgottenCount: Math.max(0, Math.floor(optNumber(raw.skippedForgottenCount) ?? 0)),
    conflictCount: Math.max(0, Math.floor(optNumber(raw.conflictCount) ?? 0)),
    error: optString(raw.error),
  };
}

export function parseSwarmMigrationPreflight(value: unknown): SwarmMigrationPreflight {
  const raw = settingsObject(value);
  const svc = text(raw.service);
  const service = (SWARM_CUTOVER_SERVICES as readonly string[]).includes(svc)
    ? (svc as SwarmCutoverService)
    : undefined;
  const parseBlockers = (input: unknown): SwarmMigrationPreflightBlocker[] =>
    rowArray(input).map(item => ({
      code: optString(item.code) ?? 'blocked',
      message: optString(item.message) ?? optString(item.code) ?? 'Blocked',
    }));
  const blockers = parseBlockers(raw.blockers);
  const warnings = parseBlockers(raw.warnings);
  return {
    service,
    ready: raw.ready === true && blockers.length === 0,
    blockers,
    warnings,
    pendingCommandsCount: Array.isArray(raw.pendingCommands) ? raw.pendingCommands.length : 0,
    pendingTasksCount: Array.isArray(raw.pendingTasks) ? raw.pendingTasks.length : 0,
    unmappedCount: Array.isArray(raw.unmapped) ? raw.unmapped.length : 0,
    checkedAt: optNumber(raw.checkedAt) ?? 0,
  };
}

export function parseSwarmMigrationCutoverResult(
  value: unknown,
  fallbackService: SwarmCutoverService,
): SwarmMigrationCutoverResult {
  const raw = settingsObject(value);
  const parsedState = parseSwarmServiceCutoverState(raw.state) ?? {
    service: fallbackService,
    readPath: 'legacy' as const,
    writePath: 'legacy' as const,
    confirmedGeneration: 0,
    entryMode: 'unknown' as const,
    updatedAt: 0,
  };
  const preflight = Object.keys(asRecord(raw.preflight)).length > 0
    ? parseSwarmMigrationPreflight(raw.preflight)
    : undefined;
  return {
    ok: raw.ok === true,
    code: optString(raw.code),
    message: optString(raw.message),
    state: parsedState,
    preflight,
  };
}

export function parseSwarmMigrationRetireResult(value: unknown): SwarmMigrationRetireResult {
  const raw = settingsObject(value);
  const retention = asRecord(raw.dataRetention);
  const entryModes: SwarmMigrationEntryMode[] = [];
  for (const mode of stringList(raw.verifiedEntryModes)) {
    if (mode === 'official' || mode === 'self_hosted') entryModes.push(mode);
  }
  const unupgradedDevices = rowArray(raw.unupgradedDevices)
    .map(item => ({
      id: optString(item.id) ?? '',
      label: optString(item.label),
      reason: optString(item.reason) ?? 'upgrade_required',
    }))
    .filter(item => Boolean(item.id));
  return {
    ok: raw.ok === true,
    code: optString(raw.code),
    message: optString(raw.message),
    cancelledPairingIds: stringList(raw.cancelledPairingIds),
    revokedClientIds: stringList(raw.revokedClientIds),
    legacyRelayDisabled: raw.legacyRelayDisabled === true,
    manualHostSwitchDisabled: raw.manualHostSwitchDisabled === true,
    preservePush: retention.preservePush !== false && raw.preservePush !== false,
    preserveBackups: raw.preserveBackups !== false,
    verifiedEntryModes: entryModes,
    unupgradedDevices,
    dataRetention: {
      legacyDataDeleted: retention.legacyDataDeleted === true,
      secretsDeleted: retention.secretsDeleted === true,
    },
    retiredAt: optNumber(raw.retiredAt) ?? 0,
  };
}

/**
 * Returns true only when legacy pairings/migration steps/cutover state exist.
 * Clean Swarm users who never used the legacy pairing network see a minimal collapsed entry.
 */
export function hasSwarmLegacyMigrationActivity(status: SwarmMigrationStatus | null): boolean {
  if (!status) return false;
  if (status.retiredAuthCount > 0) return true;
  if (status.inventory && (status.inventory.countsByScope.pairings > 0 || status.inventory.failedSources.length > 0)) {
    return true;
  }
  for (const step of SWARM_MIGRATION_STEPS) {
    if (status.steps[step].status !== 'not_started') return true;
  }
  for (const state of status.cutoverStates) {
    if (state.readPath !== 'legacy' || state.writePath !== 'legacy' || state.confirmedGeneration > 0) {
      return true;
    }
  }
  return false;
}

export function extractMigrationFailureMessage(error: unknown, fallback = ''): string {
  const rec = asRecord(error);
  const body = asRecord(rec.body);
  const nested = asRecord(rec.error);
  return (
    optString(body.message) ??
    optString(nested.message) ??
    optString(rec.message) ??
    optString(body.code) ??
    optString(rec.code) ??
    (error instanceof Error ? error.message : fallback)
  );
}
