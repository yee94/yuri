import { record } from './model';
import { native } from './runtime';
import { runtimeScopeFrom, type RuntimeScope } from './runtime-scope';

export type ConfigSyncDirection = 'push' | 'pull';

export type ConfigSyncFileItem = {
  path: string;
  bytes: number;
};

export type ConfigSyncDirItem = {
  path: string;
  fileCount: number;
  bytes: number;
};

export type ConfigSyncAgentsRootInfo = {
  fileCount: number;
  bytes: number;
};

export type ConfigSyncCredentialsInfo = {
  count: number;
  providers: string[];
};

export type ConfigSyncMagpieInfo = {
  configured: boolean;
  fileCount?: number;
  bytes?: number;
};

export type ConfigSyncInventory = {
  files: ConfigSyncFileItem[];
  directories: ConfigSyncDirItem[];
  agentsRoot: ConfigSyncAgentsRootInfo | null;
  providerCredentials: ConfigSyncCredentialsInfo | null;
  magpie: ConfigSyncMagpieInfo | null;
};

export type ConfigSyncSelections = {
  files: string[];
  directories: string[];
  agentsRoot: boolean;
  providerCredentials: boolean;
  magpie: boolean;
};

export type ConfigSyncRunSummary = {
  files: number;
  directories: number;
  agentsRoot: boolean;
  providerCredentials: boolean;
  magpie: boolean;
};

export type ConfigSyncRunRecord = {
  id: string;
  instanceId: string;
  direction: ConfigSyncDirection;
  status: 'success' | 'failure';
  startedAt: number;
  endedAt: number;
  summary: ConfigSyncRunSummary;
  error?: string;
};

export type ConfigSyncInspection = {
  connectionId: string;
  direction: ConfigSyncDirection;
  sourceInventory: ConfigSyncInventory;
  destinationExisting: string[];
  destinationAgentsRootExists: boolean;
  destinationProviderCredentialsExists: boolean;
  destinationMagpieExists: boolean;
  runs: ConfigSyncRunRecord[];
};

export type ConfigSyncTarget = {
  connectionId: string;
  label: string;
  transport?: 'ssh' | 'direct' | 'relay';
  sshHostId?: string;
};

export type ConfigSyncApplyResult = {
  ok: boolean;
  syncRunId: string;
  runs: ConfigSyncRunRecord[];
};

export const PRIMARY_CONFIG_GROUP = ['config.json', 'opencode.json', 'opencode.jsonc'] as const;

export function computeGroupCounterpartDeletes(
  selectedFiles: readonly string[],
  destinationExisting: readonly string[],
): string[] {
  const selectedPrimary = new Set(
    selectedFiles.filter(name => (PRIMARY_CONFIG_GROUP as readonly string[]).includes(name)),
  );
  if (selectedPrimary.size === 0) return [];
  const existingSet = new Set(destinationExisting);
  return PRIMARY_CONFIG_GROUP.filter(
    candidate => !selectedPrimary.has(candidate) && existingSet.has(candidate),
  );
}

export function defaultSelectionsFromInventory(inventory: ConfigSyncInventory): ConfigSyncSelections {
  return {
    files: inventory.files.map(f => f.path),
    directories: inventory.directories.map(d => d.path),
    agentsRoot: inventory.agentsRoot !== null,
    // Credentials and Magpie authorizations default unchecked until explicitly selected.
    providerCredentials: false,
    magpie: false,
  };
}

export function isInventoryEmpty(inventory: ConfigSyncInventory): boolean {
  return (
    inventory.files.length === 0 &&
    inventory.directories.length === 0 &&
    inventory.agentsRoot === null &&
    inventory.providerCredentials === null &&
    inventory.magpie === null
  );
}

export function countSelectedItems(selections: ConfigSyncSelections): number {
  return (
    selections.files.length +
    selections.directories.length +
    (selections.agentsRoot ? 1 : 0) +
    (selections.providerCredentials ? 1 : 0) +
    (selections.magpie ? 1 : 0)
  );
}

export function formatSyncBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function normalizeInventory(raw: unknown): ConfigSyncInventory {
  const row = record(raw);
  const files: ConfigSyncFileItem[] = Array.isArray(row.files)
    ? row.files
        .map(item => {
          const r = record(item);
          const p = typeof r.path === 'string' ? r.path.trim() : '';
          const bytes = typeof r.bytes === 'number' && Number.isFinite(r.bytes) ? Math.max(0, r.bytes) : 0;
          return p ? { path: p, bytes } : null;
        })
        .filter((x): x is ConfigSyncFileItem => x !== null)
    : [];

  const directories: ConfigSyncDirItem[] = Array.isArray(row.directories)
    ? row.directories
        .map(item => {
          const r = record(item);
          const p = typeof r.path === 'string' ? r.path.trim() : '';
          const fileCount = typeof r.fileCount === 'number' && Number.isFinite(r.fileCount) ? Math.max(0, Math.floor(r.fileCount)) : 0;
          const bytes = typeof r.bytes === 'number' && Number.isFinite(r.bytes) ? Math.max(0, r.bytes) : 0;
          return p ? { path: p, fileCount, bytes } : null;
        })
        .filter((x): x is ConfigSyncDirItem => x !== null)
    : [];

  let agentsRoot: ConfigSyncAgentsRootInfo | null = null;
  if (row.agentsRoot && typeof row.agentsRoot === 'object') {
    const ar = record(row.agentsRoot);
    agentsRoot = {
      fileCount: typeof ar.fileCount === 'number' && Number.isFinite(ar.fileCount) ? Math.max(0, Math.floor(ar.fileCount)) : 0,
      bytes: typeof ar.bytes === 'number' && Number.isFinite(ar.bytes) ? Math.max(0, ar.bytes) : 0,
    };
  }

  let providerCredentials: ConfigSyncCredentialsInfo | null = null;
  if (row.providerCredentials && typeof row.providerCredentials === 'object') {
    const pc = record(row.providerCredentials);
    const providers = Array.isArray(pc.providers)
      ? pc.providers.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : [];
    const count = typeof pc.count === 'number' && Number.isFinite(pc.count) ? Math.max(0, Math.floor(pc.count)) : providers.length;
    if (count > 0 || providers.length > 0) {
      providerCredentials = { count, providers };
    }
  }

  let magpie: ConfigSyncMagpieInfo | null = null;
  if (row.magpie && typeof row.magpie === 'object') {
    const m = record(row.magpie);
    if (m.configured !== false) {
      magpie = {
        configured: true,
        ...(typeof m.fileCount === 'number' && Number.isFinite(m.fileCount) ? { fileCount: Math.max(0, Math.floor(m.fileCount)) } : {}),
        ...(typeof m.bytes === 'number' && Number.isFinite(m.bytes) ? { bytes: Math.max(0, m.bytes) } : {}),
      };
    }
  }

  return { files, directories, agentsRoot, providerCredentials, magpie };
}

export function normalizeRunRecord(raw: unknown): ConfigSyncRunRecord | null {
  const r = record(raw);
  const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : '';
  if (!id) return null;
  const instanceId =
    (typeof r.instanceId === 'string' && r.instanceId.trim()) ||
    (typeof r.connectionId === 'string' && r.connectionId.trim()) ||
    '';
  const direction: ConfigSyncDirection = r.direction === 'pull' ? 'pull' : 'push';
  const status: 'success' | 'failure' = r.status === 'failure' ? 'failure' : 'success';
  const startedAt = typeof r.startedAt === 'number' && Number.isFinite(r.startedAt) ? r.startedAt : 0;
  const endedAt = typeof r.endedAt === 'number' && Number.isFinite(r.endedAt) ? r.endedAt : startedAt;
  const sum = record(r.summary);
  const summary: ConfigSyncRunSummary = {
    files: typeof sum.files === 'number' && Number.isFinite(sum.files) ? Math.max(0, Math.floor(sum.files)) : 0,
    directories: typeof sum.directories === 'number' && Number.isFinite(sum.directories) ? Math.max(0, Math.floor(sum.directories)) : 0,
    agentsRoot: sum.agentsRoot === true,
    providerCredentials: sum.providerCredentials === true,
    magpie: sum.magpie === true,
  };
  const error = typeof r.error === 'string' && r.error.trim() ? r.error.trim() : undefined;
  return { id, instanceId, direction, status, startedAt, endedAt, summary, ...(error ? { error } : {}) };
}

export function normalizeRuns(raw: unknown): ConfigSyncRunRecord[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizeRunRecord).filter((x): x is ConfigSyncRunRecord => x !== null);
}

type NativeCallFn = typeof native;

async function ensureLocalHostScope(nativeFn: NativeCallFn): Promise<RuntimeScope> {
  const activate = async () => {
    const res = record(await nativeFn<Record<string, unknown>>('connection.activate', { id: 'local' }));
    return runtimeScopeFrom(res.runtimeScope);
  };
  try {
    const existing = await activate();
    if (existing && existing.hostID === 'local') return existing;
  } catch {
    // Local server may not be started yet when the desktop booted directly into a remote host.
  }
  await nativeFn('desktop.localServer.ensure', { select: false }, { timeout: 35_000 });
  const scope = await activate();
  if (!scope || scope.hostID !== 'local') {
    throw new Error('local_host_unavailable');
  }
  return scope;
}

async function activateTargetScope(nativeFn: NativeCallFn, connectionId: string): Promise<RuntimeScope> {
  const res = record(await nativeFn<Record<string, unknown>>('connection.activate', { id: connectionId }));
  const scope = runtimeScopeFrom(res.runtimeScope);
  if (!scope || scope.hostID !== connectionId) {
    throw new Error('target_host_unavailable');
  }
  return scope;
}

async function requestJsonOnScope(
  nativeFn: NativeCallFn,
  scope: RuntimeScope,
  path: string,
  method: 'GET' | 'POST' | 'PUT',
  body?: unknown,
  timeout = 60_000,
): Promise<Record<string, unknown>> {
  const res = record(
    await nativeFn<Record<string, unknown>>(
      'runtime.request',
      {
        path,
        method,
        expectedHost: scope,
        ...(body === undefined ? {} : { body }),
      },
      { timeout },
    ),
  );
  const status = typeof res.status === 'number' ? res.status : 0;
  if (status < 200 || status >= 300) {
    const errBody = record(res.body);
    const code =
      (typeof errBody.code === 'string' && errBody.code.trim()) ||
      (typeof errBody.error === 'string' && errBody.error.trim()) ||
      (typeof errBody.message === 'string' && errBody.message.trim()) ||
      `HTTP ${status || 'error'}`;
    throw Object.assign(new Error(code), { status, code });
  }
  return record(res.body);
}

async function downloadBase64OnScope(
  nativeFn: NativeCallFn,
  scope: RuntimeScope,
  path: string,
  timeout = 120_000,
): Promise<string> {
  const res = record(
    await nativeFn<Record<string, unknown>>(
      'runtime.request',
      {
        path,
        method: 'GET',
        expectedHost: scope,
        raw: true,
        headers: { accept: 'application/octet-stream' },
      },
      { timeout },
    ),
  );
  const status = typeof res.status === 'number' ? res.status : 0;
  if (status < 200 || status >= 300) {
    throw Object.assign(new Error(`HTTP ${status || 'error'}`), { status, code: `http_${status}` });
  }
  return typeof res.base64 === 'string' ? res.base64 : '';
}

function shouldUseDirectGatewayProxy(target: ConfigSyncTarget): boolean {
  return target.transport !== 'relay';
}

function gatewayHostIdForTarget(target: ConfigSyncTarget): string {
  if (target.sshHostId && target.sshHostId.trim()) return target.sshHostId.trim();
  if (target.connectionId.startsWith('ssh:')) return target.connectionId.slice(4);
  return target.connectionId;
}

export async function inspectConfigSync(
  target: ConfigSyncTarget,
  direction: ConfigSyncDirection,
  deps: { nativeFn?: NativeCallFn } = {},
): Promise<ConfigSyncInspection> {
  const nativeFn = deps.nativeFn ?? native;
  const localScope = await ensureLocalHostScope(nativeFn);

  if (shouldUseDirectGatewayProxy(target)) {
    const hostId = gatewayHostIdForTarget(target);
    try {
      const data = await requestJsonOnScope(
        nativeFn,
        localScope,
        `/api/yuri/config-sync/remote/${encodeURIComponent(hostId)}/inspect`,
        'POST',
        { direction, instanceId: target.connectionId },
        45_000,
      );
      return {
        connectionId: target.connectionId,
        direction,
        sourceInventory: normalizeInventory(data.sourceInventory),
        destinationExisting: Array.isArray(data.destinationExisting)
          ? data.destinationExisting.filter((item): item is string => typeof item === 'string')
          : [],
        destinationAgentsRootExists: data.destinationAgentsRootExists === true,
        destinationProviderCredentialsExists: data.destinationProviderCredentialsExists === true,
        destinationMagpieExists: data.destinationMagpieExists === true,
        runs: normalizeRuns(data.runs),
      };
    } catch (err) {
      // Fall back to dual-scope inspection if the target is not in gateway's remoteHostsAdapter (e.g. legacy route).
      const status = record(err).status;
      if (status !== 404 && status !== 501) throw err;
    }
  }

  // Dual-scope path (Relay connections or targets not registered in gateway remoteHostsAdapter).
  const remoteScope = await activateTargetScope(nativeFn, target.connectionId);
  const sourceScope = direction === 'push' ? localScope : remoteScope;
  const destScope = direction === 'push' ? remoteScope : localScope;

  const sourceProbe = await requestJsonOnScope(
    nativeFn,
    sourceScope,
    '/api/yuri/config-sync/probe',
    'POST',
    { plan: { providerCredentials: true, magpie: true } },
    30_000,
  );
  const sourceInventory = normalizeInventory(sourceProbe.inventory);
  const srcFiles = sourceInventory.files.map(f => f.path);
  const srcDirs = sourceInventory.directories.map(d => d.path);
  const hasPrimary = srcFiles.some(name => (PRIMARY_CONFIG_GROUP as readonly string[]).includes(name));
  const probeDeletes = hasPrimary
    ? PRIMARY_CONFIG_GROUP.filter(candidate => !srcFiles.includes(candidate))
    : [];

  const destProbe = await requestJsonOnScope(
    nativeFn,
    destScope,
    '/api/yuri/config-sync/probe',
    'POST',
    {
      plan: {
        files: srcFiles,
        directories: srcDirs,
        deletes: probeDeletes,
        providerCredentials: true,
        magpie: true,
      },
    },
    30_000,
  );

  const runsRes = await requestJsonOnScope(
    nativeFn,
    localScope,
    `/api/yuri/config-sync/runs?instanceId=${encodeURIComponent(target.connectionId)}`,
    'GET',
    undefined,
    15_000,
  ).catch(() => ({ runs: [] }));

  const destInv = record(destProbe.inventory);
  return {
    connectionId: target.connectionId,
    direction,
    sourceInventory,
    destinationExisting: Array.isArray(destProbe.remoteExisting)
      ? destProbe.remoteExisting.filter((item): item is string => typeof item === 'string')
      : [],
    destinationAgentsRootExists: destProbe.remoteAgentsRootExists === true,
    destinationProviderCredentialsExists: destProbe.remoteProviderCredentialsExists === true,
    destinationMagpieExists: Boolean(destInv.magpie),
    runs: normalizeRuns(runsRes.runs),
  };
}

export async function applyConfigSync(
  target: ConfigSyncTarget,
  direction: ConfigSyncDirection,
  selections: ConfigSyncSelections,
  deps: { nativeFn?: NativeCallFn } = {},
): Promise<ConfigSyncApplyResult> {
  if (countSelectedItems(selections) === 0) {
    throw new Error('sync_empty_selection');
  }
  const nativeFn = deps.nativeFn ?? native;
  const localScope = await ensureLocalHostScope(nativeFn);

  if (shouldUseDirectGatewayProxy(target)) {
    const hostId = gatewayHostIdForTarget(target);
    try {
      const data = await requestJsonOnScope(
        nativeFn,
        localScope,
        `/api/yuri/config-sync/remote/${encodeURIComponent(hostId)}/apply`,
        'POST',
        { direction, instanceId: target.connectionId, selections },
        180_000,
      );
      return {
        ok: data.ok === true,
        syncRunId: typeof data.syncRunId === 'string' ? data.syncRunId : '',
        runs: normalizeRuns(data.runs),
      };
    } catch (err) {
      const status = record(err).status;
      if (status !== 404 && status !== 501) throw err;
    }
  }

  // Dual-scope pipeline (handles Relay E2EE tunnels via base64 JSON PUT).
  const remoteScope = await activateTargetScope(nativeFn, target.connectionId);
  const sourceScope = direction === 'push' ? localScope : remoteScope;
  const destScope = direction === 'push' ? remoteScope : localScope;

  const startedAt = Date.now();
  const syncRunId = `sync-${startedAt}-${Math.random().toString(16).slice(2, 10)}`;
  const summary: ConfigSyncRunSummary = {
    files: selections.files.length,
    directories: selections.directories.length,
    agentsRoot: selections.agentsRoot,
    providerCredentials: selections.providerCredentials,
    magpie: selections.magpie,
  };

  let prepared = false;
  try {
    const hasPrimary = selections.files.some(name =>
      (PRIMARY_CONFIG_GROUP as readonly string[]).includes(name),
    );
    const probeDeletes = hasPrimary
      ? PRIMARY_CONFIG_GROUP.filter(candidate => !selections.files.includes(candidate))
      : [];
    const destProbe = await requestJsonOnScope(
      nativeFn,
      destScope,
      '/api/yuri/config-sync/probe',
      'POST',
      {
        plan: {
          files: selections.files,
          directories: selections.directories,
          deletes: probeDeletes,
        },
      },
      30_000,
    );
    const destExisting = Array.isArray(destProbe.remoteExisting)
      ? destProbe.remoteExisting.filter((item): item is string => typeof item === 'string')
      : [];
    const deletes = computeGroupCounterpartDeletes(selections.files, destExisting);
    const plan = {
      files: selections.files,
      directories: selections.directories,
      deletes,
      agentsRoot: selections.agentsRoot,
      providerCredentials: selections.providerCredentials,
      magpie: selections.magpie,
    };

    await requestJsonOnScope(
      nativeFn,
      destScope,
      '/api/yuri/config-sync/prepare',
      'POST',
      { syncRunId, plan },
      30_000,
    );
    prepared = true;

    const runQuery = encodeURIComponent(syncRunId);
    const relayTransfer = async (kind: 'config' | 'agents' | 'credentials' | 'magpie', entries?: string[]) => {
      const query = entries && entries.length > 0 ? `?entries=${encodeURIComponent(entries.join(','))}` : '';
      const base64 = await downloadBase64OnScope(
        nativeFn,
        sourceScope,
        `/api/yuri/config-sync/download/${kind}${query}`,
        120_000,
      );
      if ((kind === 'config' || kind === 'agents') && !base64) return;
      await requestJsonOnScope(
        nativeFn,
        destScope,
        `/api/yuri/config-sync/put/${kind}?syncRunId=${runQuery}`,
        'PUT',
        { encoding: 'base64', data: base64 },
        120_000,
      );
    };

    if (selections.files.length > 0 || selections.directories.length > 0) {
      await relayTransfer('config', [...selections.files, ...selections.directories]);
    }
    if (selections.agentsRoot) await relayTransfer('agents');
    if (selections.providerCredentials) await relayTransfer('credentials');
    if (selections.magpie) await relayTransfer('magpie');

    await requestJsonOnScope(
      nativeFn,
      destScope,
      '/api/yuri/config-sync/finalize',
      'POST',
      { syncRunId },
      30_000,
    );

    const saved = await requestJsonOnScope(
      nativeFn,
      localScope,
      '/api/yuri/config-sync/runs',
      'POST',
      {
        id: syncRunId,
        instanceId: target.connectionId,
        direction,
        status: 'success',
        startedAt,
        endedAt: Date.now(),
        summary,
      },
      15_000,
    ).catch(() => ({ runs: [] }));

    return { ok: true, syncRunId, runs: normalizeRuns(saved.runs) };
  } catch (err) {
    if (prepared) {
      await requestJsonOnScope(
        nativeFn,
        destScope,
        '/api/yuri/config-sync/abort',
        'POST',
        { syncRunId },
        10_000,
      ).catch(() => {});
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    await requestJsonOnScope(
      nativeFn,
      localScope,
      '/api/yuri/config-sync/runs',
      'POST',
      {
        id: syncRunId,
        instanceId: target.connectionId,
        direction,
        status: 'failure',
        startedAt,
        endedAt: Date.now(),
        summary,
        error: errMsg,
      },
      15_000,
    ).catch(() => {});
    throw err;
  }
}
