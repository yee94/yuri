import fs from 'node:fs';
import path from 'node:path';
import type { Context, Handler, Mutation, Offer } from '../contracts.ts';
import { defaultConfigLocations } from '../../../plugins/config-files.ts';
import { ensureSwarmOpenCodeMigration } from '../../../plugins/opencode-migration.ts';
import type { YuriPluginHostService } from '../../../plugins/plugin-host.ts';
import { createDistributedPluginCoordinator } from './distributed-plugins.ts';
import {
  parseYuriJsoncText,
  readPersistedMeta,
  readYuriJsoncFile,
  serializeCleanDocument,
  writePersistedMeta,
  writeRawTextAtomic,
  writeYuriJsoncAtomic,
} from './file-store.ts';
import {
  applyNativeOpenCodeImport,
  previewNativeOpenCodeImport,
} from './import-native.ts';
import {
  createPurposeIsolatedSecretStore,
  urlMatchesApprovedBinding,
  type VerifiedDeviceKey,
} from './secrets.ts';
import {
  computeProviderBindingHash,
  emptySharedConfig,
  isPlainObject,
  sha256Hex,
  stableStringify,
  validatePatchChanges,
} from './schema.ts';
import type {
  AuthorizationCheck,
  AuthorizationDecision,
  ConfigChangeEvent,
  ConfigConflict,
  ConfigInvalidatedBinding,
  ConfigItemState,
  ConfigPatchInput,
  ConfigPatchResult,
  ConfigSnapshot,
  ConfigStatus,
  ConfigSyncState,
  ConfigValidationError,
  EncryptedSecretGrant,
  FileReconcileResult,
  LocalPolicy,
  ProjectConfigOverride,
  ProviderBindingView,
  ProviderConfig,
  PutSecretInput,
  ResolvedProviderSecret,
  ResolveConflictInput,
  SecretDeviceGrantInput,
  SecretGrantRecord,
  SecretGrantSyncResult,
  SecretMetadata,
  SharedPluginConfig,
  SwarmConfigFeature,
  SwarmConfigOptions,
  YuriSharedConfigDocument,
} from './types.ts';

export * from './types.ts';

interface StoredRecord<T = unknown> {
  readonly value: T | null;
  readonly deleted?: boolean;
  readonly deletedAt?: number;
  readonly deletedBy?: string;
  readonly revision: string;
  readonly updatedAt: number;
  readonly updatedBy: string;
  readonly credentialVersion?: number;
}

const SECTION_PREFIX = {
  providers: 'provider/',
  plugins: 'plugin/',
  agents: 'agent/',
  skills: 'skill/',
  commands: 'command/',
  mcp: 'mcp/',
  preferences: 'preference/',
} as const;

const SECRET_REVOCATION_PREFIX = 'secret-revocation/';
const SECRET_GRANT_SERVICE = 'config-secret-grant';
const FORBIDDEN_GRANT_KEY_FIELDS = ['devicePublicKey', 'publicKey', 'targetPublicKey', 'pubKey', 'key'] as const;

interface ReplicatedSecretRevocation {
  readonly grantId: string;
  readonly secretRef: string;
  readonly targetDeviceId: string;
  readonly issuerDeviceId: string;
  readonly revokedAt: number;
}

const safeSegment = (value: string) => value.replace(/[^a-zA-Z0-9._-]/g, '_') || 'default';

function defaultConfigPath(context: Context): string {
  return path.join(
    context.dataDir,
    'spaces',
    safeSegment(context.network.self.accountId),
    safeSegment(context.network.self.appId),
    'yuri.jsonc',
  );
}

function defaultScope(context: Context): string {
  const { accountId, appId } = context.network.self;
  return accountId && appId ? `config:${accountId}:${appId}` : 'config';
}

function parseRecord<T>(raw: string | null): StoredRecord<T> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredRecord<T>;
    if (parsed && typeof parsed === 'object' && typeof parsed.revision === 'string') return parsed;
  } catch {
    // Ignore malformed record bytes.
  }
  return null;
}

function decodeValues<T>(rawValues: readonly (string | null)[]): StoredRecord<T>[] {
  const out: StoredRecord<T>[] = [];
  for (const raw of rawValues) {
    const parsed = parseRecord<T>(raw);
    if (parsed) out.push(parsed);
  }
  return out;
}

function parsePluginConflict(a: SharedPluginConfig, b: SharedPluginConfig): boolean {
  if ((a.package ?? null) !== (b.package ?? null)) return true;
  if ((a.localPath ?? null) !== (b.localPath ?? null)) return true;
  if ((a.version ?? null) !== (b.version ?? null)) return true;
  if ((a.digest ?? null) !== (b.digest ?? null)) return true;
  if (stableStringify(a.options ?? {}) !== stableStringify(b.options ?? {})) return true;
  if (stableStringify(a.permissions ?? []) !== stableStringify(b.permissions ?? [])) return true;
  return false;
}

function parseProviderConflict(a: ProviderConfig, b: ProviderConfig, verA: number, verB: number): boolean {
  return (
    a.baseURL !== b.baseURL ||
    (a.apiKey?.secretRef ?? null) !== (b.apiKey?.secretRef ?? null) ||
    verA !== verB ||
    (a.serviceIdentity ?? null) !== (b.serviceIdentity ?? null)
  );
}

export function createConfig(context: Context, options: SwarmConfigOptions = {}): SwarmConfigFeature {
  const role = options.role ?? 'full';
  const scope = options.scope ?? defaultScope(context);
  const configPath = options.configPath ?? defaultConfigPath(context);
  const metaPath = path.join(path.dirname(configPath), '.yuri-config-meta.json');
  const localBindingsPath = path.join(path.dirname(configPath), '.yuri-local-bindings.json');
  const secretsDir = path.join(path.dirname(configPath), 'secrets');
  const now = options.now ?? (() => Date.now());
  const getPolicy = (): LocalPolicy => options.localPolicy?.() ?? {};

  const secretStore = createPurposeIsolatedSecretStore({
    secretsDir,
    role,
    accountId: context.network.self.accountId,
    appId: context.network.self.appId,
    deviceId: context.network.self.deviceId,
    networkId: context.network.self.networkId,
    masterKey: options.masterKey,
    now,
  });

  const listeners = new Set<(event: ConfigChangeEvent) => void>();
  const processedOps = new Map<string, ConfigPatchResult>();

  let meta = readPersistedMeta(metaPath);
  let lastValidDoc: YuriSharedConfigDocument = emptySharedConfig();
  let lastError: ConfigValidationError | undefined;
  let desiredRevision = meta.lastAppliedRevision || '0';
  let appliedRevision = meta.lastAppliedRevision || '0';
  let localBindings: Record<string, unknown> = (() => {
    try {
      const raw = fs.readFileSync(localBindingsPath, 'utf8');
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  })();

  let currentConflicts: ConfigConflict[] = [];
  let currentProviders = new Map<string, ProviderBindingView>();
  let currentItemStates: ConfigItemState[] = [];
  let currentServingInstances: string[] = [context.network.self.instanceId];
  const pluginArtifactStates = new Map<string, { installed: boolean; ok: boolean; version?: string; digest?: string; reason?: string }>();
  const publishedPluginIds = new Set<string>();
  let runtimePackages = new Set<string>();
  let inventoryFlight: Promise<void> | undefined;
  function refreshInventory() {
    if (!options.pluginInventory || inventoryFlight) return inventoryFlight;
    inventoryFlight = options.pluginInventory().then(value => {
      const rows = isPlainObject(value) ? value.data : value;
      if (!Array.isArray(rows)) throw new Error('Invalid plugin inventory');
      const packages = new Set<string>();
      for (const row of rows) {
        if (!isPlainObject(row) || !isPlainObject(row.state) || row.state.status !== 'active' || !isPlainObject(row.source)) continue;
        if (row.source.type === 'package' && typeof row.source.target === 'string') packages.add(row.source.target);
      }
      runtimePackages = packages;
    }).catch(() => { runtimePackages.clear(); }).finally(() => { inventoryFlight = undefined; });
    return inventoryFlight;
  }
  let opCounter = 0;
  let inLocalCommit = 0;
  let fileWatcher: fs.FSWatcher | null = null;
  let directFileWatcher: fs.FSWatcher | null = null;
  let usingRecursiveDirWatch = false;
  let watchPollTimer: ReturnType<typeof setInterval> | null = null;
  let verifyReplacement: ReturnType<typeof setTimeout> | undefined;
  let watchedFileId: string | null = null;
  let lastStatSignature: string | null = null;
  let reconcileInFlight: Promise<FileReconcileResult> | null = null;
  let reconcileRerunTrigger: 'manual' | 'watch' | 'startup' | null = null;
  let attachDirectFileWatcher: (force?: boolean, opts?: { readonly verifyAfterAttach?: boolean }) => void = () => {};
  let scheduleVerifyReplacement: () => void = () => {};
  let onBindingGrantsRevoked: (grants: readonly SecretGrantRecord[]) => void = () => {};
  let closed = false;

  const readStatSnapshot = (filePath: string): { fileId: string; signature: string } | null => {
    try {
      const stat = fs.statSync(filePath, { bigint: true });
      if (!stat.isFile()) return null;
      return {
        fileId: `${stat.dev}:${stat.ino}`,
        signature: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
      };
    } catch {
      return null;
    }
  };

  const computeRevision = (vector: Record<string, number>, fallbackDoc: YuriSharedConfigDocument): string => {
    const entries = Object.entries(vector).sort(([a], [b]) => a.localeCompare(b));
    if (entries.length === 0) return sha256Hex(stableStringify(fallbackDoc)).slice(0, 16);
    return `rev:${entries.map(([k, v]) => `${k}=${v}`).join(',')}`;
  };

  const materializeFromReplica = (): {
    doc: YuriSharedConfigDocument;
    conflicts: ConfigConflict[];
    providers: Map<string, ProviderBindingView>;
    items: ConfigItemState[];
    revision: string;
  } => {
    const policy = getPolicy();
    const deniedProviders = new Set(policy.deniedProviders ?? []);
    const deniedPlugins = new Set(policy.deniedPlugins ?? []);

    const providers: Record<string, ProviderConfig> = {};
    const plugins: Record<string, SharedPluginConfig> = {};
    const agents: Record<string, Record<string, unknown>> = {};
    const skills: Record<string, Record<string, unknown>> = {};
    const commands: Record<string, Record<string, unknown>> = {};
    const mcp: Record<string, Record<string, unknown>> = {};
    const preferences: Record<string, unknown> = {};
    const projects: Record<string, ProjectConfigOverride> = {};

    const conflicts: ConfigConflict[] = [];
    const providerViews = new Map<string, ProviderBindingView>();
    const items: ConfigItemState[] = [];

    const resolveRecords = <T>(
      key: string,
      rawValues: readonly (string | null)[],
    ): { active: StoredRecord<T> | null; concurrent: StoredRecord<T>[] } => {
      const records = decodeValues<T>(rawValues);
      if (records.length === 0) return { active: null, concurrent: [] };
      if (records.length === 1) {
        const only = records[0]!;
        return { active: only.deleted ? null : only, concurrent: records };
      }
      return { active: null, concurrent: records };
    };

    for (const [key, rawValues] of context.replica.scan(scope, '')) {
      if (key.startsWith(SECRET_REVOCATION_PREFIX)) {
        for (const raw of rawValues) {
          if (!raw) continue;
          try {
            const parsed = JSON.parse(raw) as Partial<ReplicatedSecretRevocation>;
            if (
              parsed &&
              typeof parsed.secretRef === 'string' &&
              typeof parsed.issuerDeviceId === 'string' &&
              typeof parsed.targetDeviceId === 'string' &&
              typeof parsed.grantId === 'string' &&
              parsed.targetDeviceId === context.network.self.deviceId
            ) {
              secretStore.applyRevocation({
                secretRef: parsed.secretRef,
                issuerDeviceId: parsed.issuerDeviceId,
                grantId: parsed.grantId,
                ...(typeof parsed.revokedAt === 'number' ? { revokedAt: parsed.revokedAt } : {}),
              });
            }
          } catch {
            // Ignore malformed revocation entry.
          }
        }
        continue;
      }

      if (key.startsWith(SECTION_PREFIX.providers)) {
        const id = key.slice(SECTION_PREFIX.providers.length);
        const { active, concurrent } = resolveRecords<ProviderConfig>(key, rawValues);
        const live = concurrent.filter((r) => !r.deleted && r.value);
        if (concurrent.some((r) => r.deleted) && live.length === 0) continue;

        if (live.length > 1) {
          const first = live[0]!;
          const hasConflict = live.some((other) =>
            parseProviderConflict(
              first.value!,
              other.value!,
              first.credentialVersion ?? 0,
              other.credentialVersion ?? 0,
            ),
          );
          if (hasConflict) {
            const conflict: ConfigConflict = {
              key,
              kind: 'provider',
              entityId: id,
              reason: 'Concurrent conflicting provider binding (baseURL, secretRef, identity, or credentialVersion)',
              suspended: true,
              candidates: live.map((r) => ({
                value: r.value,
                updatedAt: r.updatedAt,
                updatedBy: r.updatedBy,
                revision: r.revision,
              })),
            };
            conflicts.push(conflict);
            const sorted = [...live].sort((a, b) => a.revision.localeCompare(b.revision));
            const chosen = sorted[0]!;
            const credVer = chosen.credentialVersion ?? 0;
            const bindingHash = computeProviderBindingHash(id, chosen.value!, credVer);
            providers[id] = chosen.value!;
            providerViews.set(id, {
              providerId: id,
              baseURL: chosen.value!.baseURL,
              ...(chosen.value!.apiKey ? { apiKey: chosen.value!.apiKey } : {}),
              secretRef: chosen.value!.apiKey?.secretRef ?? null,
              credentialVersion: credVer,
              bindingRevision: `${chosen.revision}:${bindingHash.slice(0, 12)}`,
              bindingHash,
              ...(chosen.value!.probePath ? { probePath: chosen.value!.probePath } : {}),
              ...(chosen.value!.serviceIdentity ? { serviceIdentity: chosen.value!.serviceIdentity } : {}),
              ...(chosen.value!.headers ? { headers: chosen.value!.headers } : {}),
              enabled: false,
              suspended: true,
              localAuthorized: false,
              conflict,
              updatedAt: chosen.updatedAt,
            });
            items.push({
              id,
              kind: 'provider',
              syncConfirmed: true,
              installed: true,
              published: false,
              suspended: true,
              reason: 'conflict',
            });
            continue;
          }
        }

        const chosen = active ?? live[0];
        if (!chosen || !chosen.value) continue;
        const credVer = chosen.credentialVersion ?? 0;
        const bindingHash = computeProviderBindingHash(id, chosen.value, credVer);
        const denied = deniedProviders.has(id);
        const enabled = chosen.value.enabled !== false && !denied;
        providers[id] = chosen.value;
        providerViews.set(id, {
          providerId: id,
          baseURL: chosen.value.baseURL,
          ...(chosen.value.apiKey ? { apiKey: chosen.value.apiKey } : {}),
          secretRef: chosen.value.apiKey?.secretRef ?? null,
          credentialVersion: credVer,
          bindingRevision: `${chosen.revision}:${bindingHash.slice(0, 12)}`,
          bindingHash,
          ...(chosen.value.probePath ? { probePath: chosen.value.probePath } : {}),
          ...(chosen.value.serviceIdentity ? { serviceIdentity: chosen.value.serviceIdentity } : {}),
          ...(chosen.value.headers ? { headers: chosen.value.headers } : {}),
          enabled,
          suspended: denied,
          localAuthorized: !denied && role !== 'mobile',
          updatedAt: chosen.updatedAt,
        });
        items.push({
          id,
          kind: 'provider',
          syncConfirmed: true,
          installed: true,
          published: enabled,
          suspended: denied,
          ...(denied ? { reason: 'denied_by_local_policy' } : {}),
        });
        continue;
      }

      if (key.startsWith(SECTION_PREFIX.plugins)) {
        const id = key.slice(SECTION_PREFIX.plugins.length);
        const { active, concurrent } = resolveRecords<SharedPluginConfig>(key, rawValues);
        const live = concurrent.filter((r) => !r.deleted && r.value);
        if (concurrent.some((r) => r.deleted) && live.length === 0) continue;

        const anyDisabled = live.some((r) => r.value?.enabled === false) || concurrent.some((r) => r.deleted);
        if (live.length > 1) {
          const first = live[0]!;
          const hasConflict = live.some((other) => parsePluginConflict(first.value!, other.value!));
          if (hasConflict) {
            const conflict: ConfigConflict = {
              key,
              kind: 'plugin',
              entityId: id,
              reason: 'Concurrent conflicting plugin package, version, source, or options',
              suspended: true,
              candidates: live.map((r) => ({
                value: r.value,
                updatedAt: r.updatedAt,
                updatedBy: r.updatedBy,
                revision: r.revision,
              })),
            };
            conflicts.push(conflict);
            plugins[id] = { ...first.value!, enabled: false };
            items.push({
              id,
              kind: 'plugin',
              syncConfirmed: true,
              installed: false,
              published: false,
              suspended: true,
              reason: anyDisabled ? 'disabled_and_conflicted' : 'conflict',
            });
            continue;
          }
          // Non-conflicting concurrent records (e.g. only enabled toggled): disable wins!
          const merged: SharedPluginConfig = {
            ...first.value!,
            enabled: anyDisabled ? false : first.value!.enabled !== false,
          };
          const denied = deniedPlugins.has(id);
          plugins[id] = denied ? { ...merged, enabled: false } : merged;
          items.push({
            id,
            kind: 'plugin',
            syncConfirmed: true,
            installed: !denied && merged.enabled !== false && pluginArtifactStates.get(id)?.installed === true,
            published: !denied && merged.enabled !== false && publishedPluginIds.has(id),
            suspended: denied,
            ...(denied ? { reason: 'denied_by_local_policy' } : {}),
          });
          continue;
        }

        const chosen = active ?? live[0];
        if (!chosen || !chosen.value) continue;
        const denied = deniedPlugins.has(id);
        const effectiveEnabled = !denied && !anyDisabled && chosen.value.enabled !== false;
        plugins[id] = { ...chosen.value, enabled: effectiveEnabled };
        const artifact = pluginArtifactStates.get(id);
        const installed = effectiveEnabled && (artifact?.installed === true || publishedPluginIds.has(id));
        const published = installed && publishedPluginIds.has(id);
        const itemReason = denied
          ? 'denied_by_local_policy'
          : !effectiveEnabled
            ? 'disabled'
            : artifact && !artifact.ok
              ? artifact.reason ?? 'install_failed'
              : undefined;
        items.push({
          id,
          kind: 'plugin',
          syncConfirmed: true,
          installed,
          published,
          suspended: denied || Boolean(artifact && !artifact.ok),
          ...(itemReason ? { reason: itemReason } : {}),
        });
        continue;
      }

      if (key.startsWith('project/')) {
        const rest = key.slice('project/'.length);
        const slash1 = rest.indexOf('/');
        const slash2 = slash1 >= 0 ? rest.indexOf('/', slash1 + 1) : -1;
        if (slash1 <= 0 || slash2 <= slash1) continue;
        const projectId = rest.slice(0, slash1);
        const section = rest.slice(slash1 + 1, slash2) as keyof ProjectConfigOverride;
        const entityId = rest.slice(slash2 + 1);
        const { active, concurrent } = resolveRecords<unknown>(key, rawValues);
        const live = concurrent.filter((r) => !r.deleted && r.value !== null);
        const chosen = active ?? live.sort((a, b) => b.updatedAt - a.updatedAt)[0];
        if (!chosen || chosen.value === null) continue;
        const proj = (projects[projectId] ??= {});
        const bucket = ((proj as Record<string, Record<string, unknown>>)[section] ??= {});
        bucket[entityId] = chosen.value;
        continue;
      }

      const handleSimpleSection = (
        prefix: string,
        target: Record<string, unknown>,
        kind: ConfigItemState['kind'],
      ): boolean => {
        if (!key.startsWith(prefix)) return false;
        const id = key.slice(prefix.length);
        const { active, concurrent } = resolveRecords<unknown>(key, rawValues);
        const live = concurrent.filter((r) => !r.deleted && r.value !== null);
        const chosen = active ?? live.sort((a, b) => b.updatedAt - a.updatedAt)[0];
        if (!chosen || chosen.value === null) return true;
        target[id] = chosen.value;
        items.push({
          id,
          kind,
          syncConfirmed: true,
          installed: true,
          published: true,
          suspended: false,
        });
        return true;
      };

      if (handleSimpleSection(SECTION_PREFIX.agents, agents, 'agent')) continue;
      if (handleSimpleSection(SECTION_PREFIX.skills, skills, 'skill')) continue;
      if (handleSimpleSection(SECTION_PREFIX.commands, commands, 'command')) continue;
      if (handleSimpleSection(SECTION_PREFIX.mcp, mcp, 'mcp')) continue;
      if (handleSimpleSection(SECTION_PREFIX.preferences, preferences, 'preference')) continue;
    }

    const doc: YuriSharedConfigDocument = {
      version: 1,
      providers,
      plugins,
      agents,
      skills,
      commands,
      mcp,
      preferences,
      ...(Object.keys(projects).length > 0 ? { projects } : {}),
    };
    const revision = computeRevision(context.replica.vector(scope), doc);
    return { doc, conflicts, providers: providerViews, items, revision };
  };

  const persistToDiskIfFull = (doc: YuriSharedConfigDocument, nextRev: string): boolean => {
    if (role !== 'full') {
      appliedRevision = nextRev;
      return true;
    }
    try {
      const { digest } = writeYuriJsoncAtomic(configPath, doc);
      meta = {
        lastWrittenDigest: digest,
        lastAppliedRevision: nextRev,
        pendingRebuild: false,
        updatedAt: now(),
      };
      writePersistedMeta(metaPath, meta);
      appliedRevision = nextRev;
      lastStatSignature = readStatSnapshot(configPath)?.signature ?? null;
      attachDirectFileWatcher(false);
      scheduleVerifyReplacement();
      return true;
    } catch {
      meta = { ...meta, pendingRebuild: true, updatedAt: now() };
      try {
        writePersistedMeta(metaPath, meta);
      } catch {
        // Ignore secondary meta write failure.
      }
      return false;
    }
  };

  const refreshMaterialized = (optionsRefresh?: { writeDisk?: boolean; changedSections?: string[]; changedProviders?: string[]; changedPlugins?: string[] }) => {
    const previousProviders = currentProviders;
    const materialized = materializeFromReplica();
    lastValidDoc = materialized.doc;
    currentConflicts = materialized.conflicts;
    currentProviders = materialized.providers;
    currentItemStates = materialized.items;
    desiredRevision = materialized.revision;

    if (optionsRefresh?.writeDisk) {
      persistToDiskIfFull(lastValidDoc, desiredRevision);
    } else {
      appliedRevision = desiredRevision;
    }

    const invalidatedBindings: ConfigInvalidatedBinding[] = [];
    for (const [providerId, prev] of previousProviders) {
      const next = currentProviders.get(providerId);
      if (!next) {
        invalidatedBindings.push({ providerId, previousBindingRevision: prev.bindingRevision, reason: 'disabled' });
      } else if (next.suspended && !prev.suspended) {
        invalidatedBindings.push({
          providerId,
          previousBindingRevision: prev.bindingRevision,
          reason: next.conflict ? 'conflict' : 'revoked',
        });
      } else if (next.baseURL !== prev.baseURL) {
        invalidatedBindings.push({ providerId, previousBindingRevision: prev.bindingRevision, reason: 'address_changed' });
        if (next.secretRef) {
          const revoked = secretStore.invalidateGrantsForBindingChange(next.secretRef, next.bindingHash);
          if (revoked.length > 0) onBindingGrantsRevoked(revoked);
        }
      } else if (next.serviceIdentity !== prev.serviceIdentity) {
        invalidatedBindings.push({ providerId, previousBindingRevision: prev.bindingRevision, reason: 'identity_changed' });
        if (next.secretRef) {
          const revoked = secretStore.invalidateGrantsForBindingChange(next.secretRef, next.bindingHash);
          if (revoked.length > 0) onBindingGrantsRevoked(revoked);
        }
      } else if (next.credentialVersion !== prev.credentialVersion || next.secretRef !== prev.secretRef) {
        invalidatedBindings.push({ providerId, previousBindingRevision: prev.bindingRevision, reason: 'secret_rotated' });
        if (next.secretRef) {
          const revoked = secretStore.invalidateGrantsForBindingChange(next.secretRef, next.bindingHash);
          if (revoked.length > 0) onBindingGrantsRevoked(revoked);
        }
      }
    }

    const event: ConfigChangeEvent = {
      desiredRevision,
      appliedRevision,
      changedSections: optionsRefresh?.changedSections ?? [],
      changedProviders: optionsRefresh?.changedProviders ?? [...currentProviders.keys()],
      changedPlugins: optionsRefresh?.changedPlugins ?? Object.keys(lastValidDoc.plugins),
      invalidatedBindings,
    };
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors.
      }
    }
  };

  const getStatus = (): ConfigStatus => {
    const hasAnyConfig =
      Object.keys(lastValidDoc.providers).length > 0 ||
      Object.keys(lastValidDoc.plugins).length > 0 ||
      Object.keys(lastValidDoc.agents).length > 0 ||
      Object.keys(lastValidDoc.skills).length > 0 ||
      Object.keys(lastValidDoc.commands).length > 0 ||
      Object.keys(lastValidDoc.mcp).length > 0 ||
      Object.keys(lastValidDoc.preferences).length > 0;

    let state: ConfigSyncState = 'synced';
    let reason: string | undefined;
    if (lastError) {
      state = 'degraded';
      reason = lastError.code;
    } else if (currentConflicts.length > 0) {
      state = 'conflict';
      reason = 'config_conflict';
    } else if (meta.pendingRebuild) {
      state = 'degraded';
      reason = 'pending_rebuild';
    } else if (desiredRevision !== appliedRevision) {
      state = 'applying';
    } else if (!hasAnyConfig) {
      state = 'unconfigured';
    }

    return {
      desiredRevision,
      appliedRevision,
      state,
      ...(reason ? { reason } : {}),
      servingInstances: [...currentServingInstances],
      pendingRebuild: meta.pendingRebuild,
      ...(lastError ? { lastError } : {}),
      conflicts: [...currentConflicts],
      items: currentItemStates.map(item => {
        if (item.kind !== 'plugin' || item.suspended) return item;
        const plugin = lastValidDoc.plugins[item.id];
        if (!plugin || plugin.enabled === false) return item;
        const published = publishedPluginIds.has(item.id) || !!(plugin.package && options.publishesModels?.(plugin.package));
        const installed = published || pluginArtifactStates.get(item.id)?.installed === true || !!(plugin.package && runtimePackages.has(plugin.package));
        return { ...item, installed, published };
      }),
    };
  };

  const patch = async (input: ConfigPatchInput): Promise<ConfigPatchResult> => {
    if (!input.operationId || typeof input.operationId !== 'string') {
      return {
        ok: false,
        revision: desiredRevision,
        appliedRevision,
        deduplicated: false,
        status: getStatus(),
        conflicts: [...currentConflicts],
        error: { field: 'operationId', code: 'INVALID_OPERATION_ID', message: 'operationId is required' },
      };
    }

    const existingOp = processedOps.get(input.operationId);
    if (existingOp) {
      return { ...existingOp, deduplicated: true, status: getStatus() };
    }

    if (input.baseRevision && input.baseRevision !== desiredRevision && desiredRevision !== '0') {
      return {
        ok: false,
        revision: desiredRevision,
        appliedRevision,
        deduplicated: false,
        status: getStatus(),
        conflicts: [...currentConflicts],
        error: {
          field: 'baseRevision',
          code: 'REVISION_MISMATCH',
          message: `Expected baseRevision ${desiredRevision}`,
        },
      };
    }

    const validationError = validatePatchChanges(input.scope, input.changes, input.source);
    if (validationError) {
      return {
        ok: false,
        revision: desiredRevision,
        appliedRevision,
        deduplicated: false,
        status: getStatus(),
        conflicts: [...currentConflicts],
        error: validationError,
      };
    }

    if (input.scope === 'local') {
      if (input.changes.localBindings) {
        localBindings = { ...localBindings, ...input.changes.localBindings };
        fs.mkdirSync(path.dirname(localBindingsPath), { recursive: true, mode: 0o700 });
        fs.writeFileSync(localBindingsPath, JSON.stringify(localBindings, null, 2), { mode: 0o600 });
      }
      const res: ConfigPatchResult = {
        ok: true,
        revision: desiredRevision,
        appliedRevision,
        deduplicated: false,
        status: getStatus(),
        conflicts: [...currentConflicts],
      };
      processedOps.set(input.operationId, res);
      return res;
    }

    if (input.scope === 'project' && (!input.projectId || !input.projectId.trim())) {
      return {
        ok: false,
        revision: desiredRevision,
        appliedRevision,
        deduplicated: false,
        status: getStatus(),
        conflicts: [...currentConflicts],
        error: { field: 'projectId', code: 'INVALID_PROJECT_ID', message: 'projectId is required for project scope' },
      };
    }

    opCounter += 1;
    const revToken = `${context.network.self.instanceId}:${now()}:${opCounter}`;
    const timestamp = now();
    const mutations: Mutation[] = [];
    const changedSections = new Set<string>();
    const changedProviders: string[] = [];
    const changedPlugins: string[] = [];

    const makeRecord = (value: unknown, extra?: { credentialVersion?: number }): string =>
      JSON.stringify(
        value === null
          ? ({
              value: null,
              deleted: true,
              deletedAt: timestamp,
              deletedBy: context.network.self.instanceId,
              revision: revToken,
              updatedAt: timestamp,
              updatedBy: context.network.self.instanceId,
            } satisfies StoredRecord<null>)
          : ({
              value,
              revision: revToken,
              updatedAt: timestamp,
              updatedBy: context.network.self.instanceId,
              ...(extra?.credentialVersion !== undefined ? { credentialVersion: extra.credentialVersion } : {}),
            } satisfies StoredRecord),
      );

    const keyFor = (section: keyof typeof SECTION_PREFIX, id: string) =>
      input.scope === 'project' ? `project/${input.projectId}/${section}/${id}` : `${SECTION_PREFIX[section]}${id}`;

    if (input.changes.providers) {
      changedSections.add('providers');
      for (const [id, value] of Object.entries(input.changes.providers)) {
        changedProviders.push(id);
        const existingCredVer = currentProviders.get(id)?.credentialVersion ?? 0;
        mutations.push({ key: keyFor('providers', id), value: makeRecord(value, { credentialVersion: existingCredVer }) });
      }
    }
    if (input.changes.plugins) {
      changedSections.add('plugins');
      for (const [id, value] of Object.entries(input.changes.plugins)) {
        changedPlugins.push(id);
        mutations.push({ key: keyFor('plugins', id), value: makeRecord(value) });
      }
    }
    for (const section of ['agents', 'skills', 'commands', 'mcp', 'preferences'] as const) {
      const map = input.changes[section];
      if (!map) continue;
      changedSections.add(section);
      for (const [id, value] of Object.entries(map)) {
        mutations.push({ key: keyFor(section, id), value: makeRecord(value) });
      }
    }

    if (mutations.length > 0) {
      inLocalCommit += 1;
      try {
        await context.replica.write(scope, mutations);
      } finally {
        inLocalCommit -= 1;
      }
      lastError = undefined;
      refreshMaterialized({
        writeDisk: input.source !== 'file',
        changedSections: [...changedSections],
        changedProviders,
        changedPlugins,
      });
    }

    const result: ConfigPatchResult = {
      ok: true,
      revision: desiredRevision,
      appliedRevision,
      deduplicated: false,
      status: getStatus(),
      conflicts: [...currentConflicts],
    };
    processedOps.set(input.operationId, result);
    return result;
  };

  const diffDocumentsToPatch = (prev: YuriSharedConfigDocument, next: YuriSharedConfigDocument): ConfigPatchInput['changes'] | null => {
    const changes: Record<string, Record<string, unknown>> = {};
    let hasChanges = false;
    for (const section of ['providers', 'plugins', 'agents', 'skills', 'commands', 'mcp', 'preferences'] as const) {
      const before = prev[section] as Record<string, unknown>;
      const after = next[section] as Record<string, unknown>;
      const diff: Record<string, unknown> = {};
      for (const key of Object.keys(before)) {
        if (!Object.hasOwn(after, key)) {
          diff[key] = null;
          hasChanges = true;
        }
      }
      for (const key of Object.keys(after)) {
        if (stableStringify(before[key]) !== stableStringify(after[key])) {
          diff[key] = after[key];
          hasChanges = true;
        }
      }
      if (Object.keys(diff).length > 0) changes[section] = diff;
    }
    return hasChanges ? (changes as ConfigPatchInput['changes']) : null;
  };

  const diffProjectOverrides = (
    prev: YuriSharedConfigDocument,
    next: YuriSharedConfigDocument,
  ): Array<{ projectId: string; changes: ConfigPatchInput['changes'] }> => {
    const prevProjects = prev.projects ?? {};
    const nextProjects = next.projects ?? {};
    const allIds = new Set([...Object.keys(prevProjects), ...Object.keys(nextProjects)]);
    const out: Array<{ projectId: string; changes: ConfigPatchInput['changes'] }> = [];
    for (const projectId of allIds) {
      const before = prevProjects[projectId] ?? {};
      const after = nextProjects[projectId] ?? {};
      const changes: Record<string, Record<string, unknown>> = {};
      let hasChanges = false;
      for (const section of ['providers', 'plugins', 'agents', 'skills', 'commands', 'mcp', 'preferences'] as const) {
        const bSec = (before[section] ?? {}) as Record<string, unknown>;
        const aSec = (after[section] ?? {}) as Record<string, unknown>;
        const diff: Record<string, unknown> = {};
        for (const key of Object.keys(bSec)) {
          if (!Object.hasOwn(aSec, key)) {
            diff[key] = null;
            hasChanges = true;
          }
        }
        for (const key of Object.keys(aSec)) {
          if (stableStringify(bSec[key]) !== stableStringify(aSec[key])) {
            diff[key] = aSec[key];
            hasChanges = true;
          }
        }
        if (Object.keys(diff).length > 0) changes[section] = diff;
      }
      if (hasChanges) out.push({ projectId, changes: changes as ConfigPatchInput['changes'] });
    }
    return out;
  };

  const readRawFile = () => {
    try {
      const content = fs.readFileSync(configPath, 'utf8');
      return { exists: true, fileName: path.basename(configPath), path: configPath, content };
    } catch {
      const content = `${JSON.stringify(serializeCleanDocument(lastValidDoc), null, 2)}\n`;
      return { exists: false, fileName: path.basename(configPath), path: configPath, content };
    }
  };

  const commitRawFile = async (content: string, operationId: string): Promise<ConfigPatchResult> => {
    const parsed = parseYuriJsoncText(content);
    if (!parsed.ok) {
      return {
        ok: false,
        revision: desiredRevision,
        appliedRevision,
        deduplicated: false,
        status: getStatus(),
        conflicts: [...currentConflicts],
        error: parsed.error,
      };
    }

    const sharedDiff = diffDocumentsToPatch(lastValidDoc, parsed.document);
    const projectDiffs = diffProjectOverrides(lastValidDoc, parsed.document);
    let lastResult: ConfigPatchResult = {
      ok: true,
      revision: desiredRevision,
      appliedRevision,
      deduplicated: false,
      status: getStatus(),
      conflicts: [...currentConflicts],
    };

    if (sharedDiff) {
      lastResult = await patch({
        scope: 'shared',
        operationId: `${operationId}:shared`,
        source: 'file',
        changes: sharedDiff,
      });
      if (!lastResult.ok) return lastResult;
    }

    for (const projDiff of projectDiffs) {
      lastResult = await patch({
        scope: 'project',
        projectId: projDiff.projectId,
        operationId: `${operationId}:project:${projDiff.projectId}`,
        source: 'file',
        changes: projDiff.changes,
      });
      if (!lastResult.ok) return lastResult;
    }

    if (role === 'full') {
      try {
        const { digest } = writeRawTextAtomic(configPath, content);
        meta = {
          lastWrittenDigest: digest,
          lastAppliedRevision: desiredRevision,
          pendingRebuild: false,
          updatedAt: now(),
        };
        writePersistedMeta(metaPath, meta);
        appliedRevision = desiredRevision;
        lastStatSignature = readStatSnapshot(configPath)?.signature ?? null;
        attachDirectFileWatcher(false);
        scheduleVerifyReplacement();
      } catch {
        meta = { ...meta, pendingRebuild: true, updatedAt: now() };
        try {
          writePersistedMeta(metaPath, meta);
        } catch {
          // ignore
        }
      }
    }
    lastError = undefined;
    return {
      ...lastResult,
      revision: desiredRevision,
      appliedRevision,
      status: getStatus(),
      conflicts: [...currentConflicts],
    };
  };

  const runReconcilePass = async (trigger: 'manual' | 'watch' | 'startup'): Promise<FileReconcileResult> => {
    if (closed || role !== 'full') {
      return { ok: true, changed: false, revision: desiredRevision, pendingRebuild: false };
    }
    const statBeforeRead = readStatSnapshot(configPath);
    const read = readYuriJsoncFile(configPath);
    const statAtRead = readStatSnapshot(configPath) ?? statBeforeRead;
    lastStatSignature = statAtRead?.signature ?? null;
    if (!read.ok) {
      lastError = read.error;
      attachDirectFileWatcher(false);
      return { ok: false, changed: false, revision: desiredRevision, pendingRebuild: meta.pendingRebuild, error: read.error };
    }
    if (!read.exists) {
      // Avoid racing an external editor's unlink-before-rename during transient watch events.
      if (trigger === 'watch' && !meta.pendingRebuild && meta.lastWrittenDigest !== null) {
        return { ok: true, changed: false, revision: desiredRevision, pendingRebuild: meta.pendingRebuild };
      }
      if (
        meta.pendingRebuild ||
        Object.keys(lastValidDoc.providers).length > 0 ||
        Object.keys(lastValidDoc.plugins).length > 0
      ) {
        persistToDiskIfFull(lastValidDoc, desiredRevision);
      }
      return { ok: true, changed: false, revision: desiredRevision, pendingRebuild: meta.pendingRebuild };
    }

    attachDirectFileWatcher(false, { verifyAfterAttach: trigger !== 'startup' });

    // Same digest as last self-write: disk has no external edits.
    if (meta.lastWrittenDigest && read.digest === meta.lastWrittenDigest) {
      const replicaAhead =
        meta.pendingRebuild ||
        meta.lastAppliedRevision !== desiredRevision ||
        diffDocumentsToPatch(read.document, lastValidDoc) !== null;
      if (replicaAhead) {
        persistToDiskIfFull(lastValidDoc, desiredRevision);
      }
      lastError = undefined;
      return { ok: true, changed: false, revision: desiredRevision, pendingRebuild: meta.pendingRebuild };
    }

    const diff = diffDocumentsToPatch(lastValidDoc, read.document);
    if (!diff) {
      meta = {
        lastWrittenDigest: read.digest,
        lastAppliedRevision: desiredRevision,
        pendingRebuild: false,
        updatedAt: now(),
      };
      writePersistedMeta(metaPath, meta);
      lastStatSignature = statAtRead?.signature ?? null;
      lastError = undefined;
      return { ok: true, changed: false, revision: desiredRevision, pendingRebuild: false };
    }

    // Include transition context (fromRevision + fromDigest -> toDigest) so A -> B -> A reverts are never skipped.
    const previousDigest = meta.lastWrittenDigest ?? 'none';
    const patchRes = await patch({
      scope: 'shared',
      operationId: `file:${desiredRevision}:${previousDigest}:${read.digest}`,
      source: 'file',
      changes: diff,
    });
    if (!patchRes.ok) {
      lastError = patchRes.error;
      return { ok: false, changed: false, revision: desiredRevision, pendingRebuild: meta.pendingRebuild, error: patchRes.error };
    }
    meta = {
      lastWrittenDigest: read.digest,
      lastAppliedRevision: desiredRevision,
      pendingRebuild: false,
      updatedAt: now(),
    };
    writePersistedMeta(metaPath, meta);
    // Record the stat of the reconciled bytes (never the post-await stat) and rerun if disk changed mid-patch.
    lastStatSignature = statAtRead?.signature ?? null;
    const statAfterPatch = readStatSnapshot(configPath);
    if (
      (statAfterPatch?.signature ?? null) !== lastStatSignature ||
      (!usingRecursiveDirWatch && statAfterPatch && watchedFileId !== statAfterPatch.fileId)
    ) {
      attachDirectFileWatcher(false);
      if (reconcileRerunTrigger === null) {
        reconcileRerunTrigger = 'watch';
      }
    }
    lastError = undefined;
    if (trigger === 'watch') {
      scheduleVerifyReplacement();
    }
    return { ok: true, changed: true, revision: desiredRevision, pendingRebuild: false };
  };

  const reconcileFileInternal = (trigger: 'manual' | 'watch' | 'startup'): Promise<FileReconcileResult> => {
    if (reconcileInFlight) {
      // Upgrade pending rerun trigger priority (manual > startup > watch) so latest disk state is never dropped.
      if (
        reconcileRerunTrigger === null ||
        trigger === 'manual' ||
        (trigger === 'startup' && reconcileRerunTrigger === 'watch')
      ) {
        reconcileRerunTrigger = trigger;
      }
      return reconcileInFlight;
    }
    const task = (async () => {
      let currentTrigger: 'manual' | 'watch' | 'startup' = trigger;
      let latest = await runReconcilePass(currentTrigger);
      while (!closed && reconcileRerunTrigger !== null) {
        currentTrigger = reconcileRerunTrigger;
        reconcileRerunTrigger = null;
        latest = await runReconcilePass(currentTrigger);
      }
      return latest;
    })();
    reconcileInFlight = task;
    return task.finally(() => {
      if (reconcileInFlight === task) reconcileInFlight = null;
    });
  };

  const reconcileFile = (): Promise<FileReconcileResult> => reconcileFileInternal('manual');

  // Initial load from replica (without overwriting unhandled external edits on disk!).
  refreshMaterialized({ writeDisk: false });

  // Subscribe to replica sync updates from other nodes.
  const unsubReplica = context.replica.subscribe((changedScope) => {
    if (closed || changedScope !== scope || inLocalCommit > 0) return;
    // Check if disk has an unhandled external edit before writing over it.
    if (role === 'full' && fs.existsSync(configPath)) {
      const disk = readYuriJsoncFile(configPath);
      const hasUnhandledExternalEdit =
        !disk.ok || (meta.lastWrittenDigest !== null && disk.digest !== meta.lastWrittenDigest);
      refreshMaterialized({ writeDisk: !hasUnhandledExternalEdit });
      if (hasUnhandledExternalEdit) {
        meta = { ...meta, pendingRebuild: true, updatedAt: now() };
        try {
          writePersistedMeta(metaPath, meta);
        } catch {
          // ignore
        }
      }
      return;
    }
    refreshMaterialized({ writeDisk: role === 'full' });
  });

  const distributedPlugins = createDistributedPluginCoordinator({
    context,
    getConfigRevision: () => desiredRevision,
    getPluginConfigs: () => lastValidDoc.plugins,
    getConflictedPluginIds: () => new Set(currentConflicts.filter((c) => c.kind === 'plugin').map((c) => c.entityId)),
    getArtifactReady: (pluginId) => {
      const state = pluginArtifactStates.get(pluginId);
      return state ? state.ok && state.installed : options.artifactLoader === undefined;
    },
    getPolicy,
    hasResource: (ref) => options.hasResource?.(ref) ?? false,
    ownedResources: () => options.ownedResources?.() ?? [],
    now,
    onPublishedChange: (publishedIds, serving) => {
      publishedPluginIds.clear();
      for (const id of publishedIds) publishedPluginIds.add(id);
      currentServingInstances = [...serving];
    },
  });

  let boundPluginHost: YuriPluginHostService | null = null;
  let unbindDistributedPluginHost: (() => void) | null = null;

  const refreshPluginOffers = async (): Promise<void> => {
    if (options.artifactLoader) {
      const policy = getPolicy();
      const deniedPlugins = new Set(policy.deniedPlugins ?? []);
      const conflictedPlugins = new Set(
        currentConflicts.filter((c) => c.kind === 'plugin').map((c) => c.entityId),
      );
      for (const [pluginId, pluginCfg] of Object.entries(lastValidDoc.plugins)) {
        if (deniedPlugins.has(pluginId) || conflictedPlugins.has(pluginId) || pluginCfg.enabled === false) {
          pluginArtifactStates.delete(pluginId);
          publishedPluginIds.delete(pluginId);
          continue;
        }
        try {
          const check = await options.artifactLoader(pluginId, pluginCfg);
          pluginArtifactStates.set(pluginId, check);
          if (!check.ok || !check.installed) {
            publishedPluginIds.delete(pluginId);
          }
        } catch (error) {
          pluginArtifactStates.set(pluginId, {
            ok: false,
            installed: false,
            reason: error instanceof Error ? error.message : 'artifact_check_failed',
          });
          publishedPluginIds.delete(pluginId);
        }
      }
      for (const existingId of [...pluginArtifactStates.keys()]) {
        if (!Object.hasOwn(lastValidDoc.plugins, existingId)) {
          pluginArtifactStates.delete(existingId);
          publishedPluginIds.delete(existingId);
        }
      }
    }
    await distributedPlugins.rebuildAndPublish();
    const materialized = materializeFromReplica();
    currentItemStates = materialized.items;
  };

  scheduleVerifyReplacement = () => {
    if (closed || role !== 'full' || !(options.watchFile ?? true)) return;
    // One-shot post-replace check (not recurring polling): covers writes coalesced into OS watch arming window.
    clearTimeout(verifyReplacement);
    verifyReplacement = setTimeout(checkWatchedFile, 100);
    verifyReplacement.unref?.();
  };

  attachDirectFileWatcher = (force = false, attachOpts?: { readonly verifyAfterAttach?: boolean }) => {
    if (closed || role !== 'full' || !(options.watchFile ?? true) || usingRecursiveDirWatch) return;
    const stat = readStatSnapshot(configPath);
    if (!stat) {
      directFileWatcher?.close();
      directFileWatcher = null;
      watchedFileId = null;
      return;
    }
    const previousFileId = watchedFileId;
    if (!force && directFileWatcher && previousFileId === stat.fileId) return;
    try {
      directFileWatcher?.close();
      directFileWatcher = fs.watch(configPath, { persistent: false }, (eventType) => {
        if (closed) return;
        if (eventType === 'rename') {
          attachDirectFileWatcher(true);
        }
        void reconcileFileInternal('watch');
      });
      directFileWatcher.on('error', () => {
        directFileWatcher?.close();
        directFileWatcher = null;
        watchedFileId = null;
      });
      watchedFileId = stat.fileId;
      if (attachOpts?.verifyAfterAttach !== false) {
        scheduleVerifyReplacement();
      }
    } catch {
      directFileWatcher = null;
      watchedFileId = null;
    }
  };

  function checkWatchedFile() {
    if (closed) return;
    const stat = readStatSnapshot(configPath);
    if (!usingRecursiveDirWatch && stat && (!directFileWatcher || watchedFileId !== stat.fileId)) {
      attachDirectFileWatcher(false);
    }
    if ((stat?.signature ?? null) !== lastStatSignature || meta.pendingRebuild) {
      void reconcileFileInternal('watch');
    }
  }

  if (role === 'full' && (options.watchFile ?? true)) {
    try {
      const watchDir = path.dirname(configPath);
      const targetName = path.basename(configPath);
      fs.mkdirSync(watchDir, { recursive: true, mode: 0o700 });
      const onDirEvent = (_event: string, fileName: string | Buffer | null) => {
        if (closed) return;
        const name = typeof fileName === 'string' ? fileName : fileName ? fileName.toString('utf8') : '';
        if (!name || name === targetName || name.startsWith(`${targetName}.`)) {
          if (!usingRecursiveDirWatch) {
            attachDirectFileWatcher(false);
          }
          void reconcileFileInternal('watch');
        }
      };
      // On macOS, recursive FSEvents tracks the path continuously across atomic rename + immediate in-place writes
      // without per-inode direct watcher close/recreate churn (which restarts Bun's FSEventStream and drops events).
      if (process.platform === 'darwin') {
        try {
          fileWatcher = fs.watch(watchDir, { persistent: false, recursive: true }, onDirEvent);
          usingRecursiveDirWatch = true;
        } catch {
          fileWatcher = fs.watch(watchDir, { persistent: false }, onDirEvent);
          usingRecursiveDirWatch = false;
        }
      } else {
        fileWatcher = fs.watch(watchDir, { persistent: false }, onDirEvent);
      }
      fileWatcher.on('error', () => {
        // Watching is best-effort.
      });
      if (!usingRecursiveDirWatch) {
        attachDirectFileWatcher(true, { verifyAfterAttach: false });
      }
    } catch {
      // Ignore watch quota errors.
    }

    const pollIntervalMs = options.watchPollIntervalMs ?? 5000;
    if (pollIntervalMs > 0) {
      watchPollTimer = setInterval(checkWatchedFile, pollIntervalMs);
      watchPollTimer.unref?.();
    }

    // Reconcile any pre-existing external edits or pending rebuilds automatically on startup.
    if (fs.existsSync(configPath) || meta.pendingRebuild) {
      void reconcileFileInternal('startup');
    }
  }

  const getEffectiveDocument = (projectId?: string): YuriSharedConfigDocument => {
    if (!projectId || !lastValidDoc.projects?.[projectId]) return lastValidDoc;
    const override = lastValidDoc.projects[projectId]!;
    return {
      version: 1,
      providers: { ...lastValidDoc.providers, ...(override.providers ?? {}) },
      plugins: { ...lastValidDoc.plugins, ...(override.plugins ?? {}) },
      agents: { ...lastValidDoc.agents, ...(override.agents ?? {}) },
      skills: { ...lastValidDoc.skills, ...(override.skills ?? {}) },
      commands: { ...lastValidDoc.commands, ...(override.commands ?? {}) },
      mcp: { ...lastValidDoc.mcp, ...(override.mcp ?? {}) },
      preferences: { ...lastValidDoc.preferences, ...(override.preferences ?? {}) },
      ...(lastValidDoc.projects ? { projects: lastValidDoc.projects } : {}),
    };
  };

  const getSnapshot = (projectId?: string): ConfigSnapshot => ({
    desiredRevision,
    appliedRevision,
    config: getEffectiveDocument(projectId),
    localBindings: { ...localBindings },
    conflicts: [...currentConflicts],
    status: getStatus(),
  });

  const listProviders = (projectId?: string): readonly ProviderBindingView[] => {
    const base = new Map(currentProviders);
    if (projectId && lastValidDoc.projects?.[projectId]?.providers) {
      const deniedProviders = new Set(getPolicy().deniedProviders ?? []);
      for (const [id, override] of Object.entries(lastValidDoc.projects[projectId]!.providers!)) {
        const existing = base.get(id);
        const credVer = existing?.credentialVersion ?? 0;
        const bindingHash = computeProviderBindingHash(id, override, credVer);
        const denied = deniedProviders.has(id);
        base.set(id, {
          providerId: id,
          baseURL: override.baseURL,
          ...(override.apiKey ? { apiKey: override.apiKey } : {}),
          secretRef: override.apiKey?.secretRef ?? null,
          credentialVersion: credVer,
          bindingRevision: `${desiredRevision}:${bindingHash.slice(0, 12)}`,
          bindingHash,
          ...(override.probePath ? { probePath: override.probePath } : {}),
          ...(override.serviceIdentity ? { serviceIdentity: override.serviceIdentity } : {}),
          ...(override.headers ? { headers: override.headers } : {}),
          enabled: override.enabled !== false && !denied,
          suspended: denied,
          localAuthorized: !denied && role !== 'mobile',
          updatedAt: existing?.updatedAt ?? now(),
        });
      }
    }
    return [...base.values()];
  };

  const getProvider = (providerId: string, projectId?: string): ProviderBindingView | null =>
    listProviders(projectId).find((item) => item.providerId === providerId) ?? null;

  const resolveConflict = async (input: ResolveConflictInput): Promise<ConfigPatchResult> => {
    const conflict = currentConflicts.find((c) => c.key === input.key);
    if (!conflict) {
      return {
        ok: false,
        revision: desiredRevision,
        appliedRevision,
        deduplicated: false,
        status: getStatus(),
        conflicts: [...currentConflicts],
        error: { field: 'key', code: 'CONFLICT_NOT_FOUND', message: 'Conflict not found' },
      };
    }
    let chosen: unknown;
    if (input.resolution === 'keep_first') chosen = conflict.candidates[0]?.value;
    else if (input.resolution === 'keep_second') chosen = conflict.candidates[1]?.value;
    else if (input.resolution === 'disable') {
      chosen = isPlainObject(conflict.candidates[0]?.value)
        ? { ...conflict.candidates[0]!.value, enabled: false }
        : { enabled: false };
    } else {
      chosen = input.value;
    }
    if (conflict.kind === 'provider') {
      return patch({
        scope: 'shared',
        operationId: input.operationId,
        changes: { providers: { [conflict.entityId]: chosen as ProviderConfig } },
      });
    }
    if (conflict.kind === 'plugin') {
      return patch({
        scope: 'shared',
        operationId: input.operationId,
        changes: { plugins: { [conflict.entityId]: chosen as SharedPluginConfig } },
      });
    }
    return {
      ok: false,
      revision: desiredRevision,
      appliedRevision,
      deduplicated: false,
      status: getStatus(),
      conflicts: [...currentConflicts],
      error: { field: 'key', code: 'UNSUPPORTED_CONFLICT', message: 'Unsupported conflict kind' },
    };
  };

  const checkAuthorization = (check: AuthorizationCheck): AuthorizationDecision => {
    const policy = getPolicy();
    const deniedGrants = new Set(policy.deniedGrants ?? []);
    if (check.requiredGrants) {
      for (const grant of check.requiredGrants) {
        if (deniedGrants.has(grant)) return { allowed: false, reason: `grant_denied:${grant}` };
        if (check.callerGrants && !check.callerGrants.includes(grant)) {
          return { allowed: false, reason: `missing_grant:${grant}` };
        }
      }
    }
    if (check.action === 'run_plugin' && check.pluginId) {
      if ((policy.deniedPlugins ?? []).includes(check.pluginId)) {
        return { allowed: false, reason: 'plugin_denied_by_local_policy' };
      }
    }
    if (check.action === 'execute_project' && check.projectId) {
      if (policy.allowedProjects && !policy.allowedProjects.includes(check.projectId)) {
        return { allowed: false, reason: 'project_denied_by_local_policy' };
      }
    }
    if (check.action === 'use_secret' && check.secretRef) {
      if (role === 'mobile') return { allowed: false, reason: 'mobile_cannot_extract_secret' };
      if (policy.allowedSecrets && !policy.allowedSecrets.includes(check.secretRef)) {
        return { allowed: false, reason: 'secret_denied_by_local_policy' };
      }
    }
    return { allowed: true };
  };

  const findProviderBySecretRef = (secretRef: string): ProviderBindingView | undefined =>
    [...currentProviders.values()].find((p) => p.secretRef === secretRef);

  const putSecret = async (input: PutSecretInput): Promise<SecretMetadata> => {
    const targetProvider = input.providerId
      ? currentProviders.get(input.providerId)
      : findProviderBySecretRef(input.secretRef);
    const nextVersion = secretStore.getVersion(input.secretRef) + 1;
    const providerDoc = targetProvider ? lastValidDoc.providers[targetProvider.providerId] : undefined;
    const nextBindingHash =
      targetProvider && providerDoc
        ? computeProviderBindingHash(
            targetProvider.providerId,
            { ...providerDoc, apiKey: { secretRef: input.secretRef } },
            nextVersion,
          )
        : undefined;

    const metaResult = secretStore.put({
      secretRef: input.secretRef,
      value: input.value,
      purpose: input.purpose,
      bindingHash: nextBindingHash,
    });

    // Atomically commit credentialVersion onto every provider referencing this secretRef.
    const linkedProviders = new Set<string>();
    if (input.providerId && lastValidDoc.providers[input.providerId]) {
      linkedProviders.add(input.providerId);
    }
    for (const [pid, cfg] of Object.entries(lastValidDoc.providers)) {
      if (cfg.apiKey?.secretRef === input.secretRef) linkedProviders.add(pid);
    }
    if (linkedProviders.size > 0) {
      opCounter += 1;
      const revToken = `${context.network.self.instanceId}:${now()}:${opCounter}`;
      const timestamp = now();
      const mutations: Mutation[] = [];
      for (const pid of linkedProviders) {
        const cfg = lastValidDoc.providers[pid]!;
        const updatedCfg: ProviderConfig = { ...cfg, apiKey: { secretRef: input.secretRef } };
        mutations.push({
          key: `${SECTION_PREFIX.providers}${pid}`,
          value: JSON.stringify({
            value: updatedCfg,
            revision: revToken,
            updatedAt: timestamp,
            updatedBy: context.network.self.instanceId,
            credentialVersion: metaResult.credentialVersion,
          } satisfies StoredRecord<ProviderConfig>),
        });
      }
      inLocalCommit += 1;
      try {
        await context.replica.write(scope, mutations);
      } finally {
        inLocalCommit -= 1;
      }
      refreshMaterialized({
        writeDisk: role === 'full',
        changedSections: ['providers'],
        changedProviders: [...linkedProviders],
      });
    }
    if (input.allowedDevices && input.allowedDevices.length > 0) {
      for (const deviceId of input.allowedDevices) {
        if (!deviceId || deviceId === context.network.self.deviceId) continue;
        await approveSecretDevice({
          secretRef: input.secretRef,
          deviceId,
          ...(nextBindingHash ? { bindingHash: nextBindingHash } : {}),
        });
      }
      return secretStore.list().find((m) => m.secretRef === input.secretRef) ?? metaResult;
    }
    return metaResult;
  };

  const syncSecretGrantOffers = async (): Promise<readonly Offer[]> => {
    try {
      if (typeof context.network.syncService === 'function') {
        return await context.network.syncService(SECRET_GRANT_SERVICE);
      }
    } catch {
      // Fall back to cached offers if live directory sync fails transiently.
    }
    return context.network.list(SECRET_GRANT_SERVICE);
  };

  const extractVerifiedKeyFromOffer = (offer: Offer): VerifiedDeviceKey | null => {
    const meta = offer.metadata;
    if (!meta || meta.role === 'mobile' || meta.deviceKeyAlg !== 'x25519-spki') return null;
    if (typeof meta.devicePublicKey !== 'string') return null;
    const expectedFp = typeof meta.deviceKeyFingerprint === 'string' ? meta.deviceKeyFingerprint : undefined;
    try {
      return secretStore.recordVerifiedPeerKey(offer.deviceId, meta.devicePublicKey, expectedFp);
    } catch {
      return null;
    }
  };

  const resolveVerifiedPeerGrantOffers = async (
    deviceId: string,
    preferredInstanceId?: string,
  ): Promise<{ readonly offers: readonly Offer[]; readonly key: VerifiedDeviceKey } | null> => {
    const allOffers = await syncSecretGrantOffers();
    const candidates = allOffers
      .filter((o) => o.deviceId === deviceId)
      .sort((a, b) => {
        if (preferredInstanceId) {
          const aMatch = a.instanceId === preferredInstanceId ? 1 : 0;
          const bMatch = b.instanceId === preferredInstanceId ? 1 : 0;
          if (aMatch !== bMatch) return bMatch - aMatch;
        }
        return Number(b.revision || 0) - Number(a.revision || 0) || b.expiresAt - a.expiresAt;
      });
    const verifiedOffers: Offer[] = [];
    let verifiedKey: VerifiedDeviceKey | null = null;
    for (const offer of candidates) {
      const parsed = extractVerifiedKeyFromOffer(offer);
      if (!parsed) continue;
      if (!verifiedKey) {
        verifiedKey = parsed;
        verifiedOffers.push(offer);
      } else if (parsed.fingerprint === verifiedKey.fingerprint) {
        verifiedOffers.push(offer);
      }
    }
    if (!verifiedKey || verifiedOffers.length === 0) return null;
    return { offers: verifiedOffers, key: verifiedKey };
  };

  const publishRevocationNotifications = async (grants: readonly SecretGrantRecord[]): Promise<void> => {
    if (grants.length === 0 || closed) return;
    const mutations: Mutation[] = [];
    for (const grant of grants) {
      const payload: ReplicatedSecretRevocation = {
        grantId: grant.grantId,
        secretRef: grant.secretRef,
        targetDeviceId: grant.deviceId,
        issuerDeviceId: context.network.self.deviceId,
        revokedAt: grant.revokedAt ?? now(),
      };
      mutations.push({
        key: `${SECRET_REVOCATION_PREFIX}${encodeURIComponent(grant.secretRef)}/${encodeURIComponent(grant.deviceId)}/${encodeURIComponent(grant.grantId)}`,
        value: JSON.stringify(payload),
      });
    }
    inLocalCommit += 1;
    try {
      await context.replica.write(scope, mutations);
    } catch {
      // Replica write is best-effort if replica is closing.
    } finally {
      inLocalCommit -= 1;
    }

    const allOffers = await syncSecretGrantOffers();
    await Promise.allSettled(
      grants.map(async (grant) => {
        const peerOffers = allOffers.filter((o) => o.deviceId === grant.deviceId && o.metadata?.role !== 'mobile');
        if (peerOffers.length === 0) return;
        await context.network.request(
          peerOffers,
          new Request('http://swarm.local/secret-grant/revoke', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              secretRef: grant.secretRef,
              grantId: grant.grantId,
              revokedAt: grant.revokedAt ?? now(),
            }),
          }),
        );
      }),
    );
  };
  onBindingGrantsRevoked = (grants) => {
    void publishRevocationNotifications(grants);
  };

  const deleteSecret = async (secretRef: string): Promise<boolean> => {
    const { deleted, revokedGrants } = secretStore.delete(secretRef);
    if (revokedGrants.length > 0) {
      await publishRevocationNotifications(revokedGrants);
    }
    if (deleted) {
      const linked = [...currentProviders.values()].filter((p) => p.secretRef === secretRef);
      if (linked.length > 0) {
        refreshMaterialized({
          writeDisk: false,
          changedSections: ['providers'],
          changedProviders: linked.map((p) => p.providerId),
        });
      }
    }
    return deleted;
  };

  const expectedBindingHashForGrant = (secretRef: string, credentialVersion: number): string | undefined => {
    const linked = findProviderBySecretRef(secretRef);
    if (!linked) return undefined;
    const providerDoc = lastValidDoc.providers[linked.providerId];
    if (!providerDoc) return linked.bindingHash;
    return computeProviderBindingHash(linked.providerId, providerDoc, credentialVersion);
  };

  const approveSecretDevice = async (input: SecretDeviceGrantInput): Promise<SecretGrantRecord> => {
    const rawInput = input as unknown as Record<string, unknown>;
    for (const forbidden of FORBIDDEN_GRANT_KEY_FIELDS) {
      if (rawInput[forbidden] !== undefined) {
        throw new Error('DEVICE_KEY_SELF_REPORT_FORBIDDEN: Target device public key must be resolved from Tandem SDK, not supplied by caller');
      }
    }
    const linked = findProviderBySecretRef(input.secretRef);
    const bindingHash = input.bindingHash ?? linked?.bindingHash ?? '';
    const peer = await resolveVerifiedPeerGrantOffers(input.deviceId);
    const verifiedTargetKey = peer?.key ?? secretStore.getVerifiedPeerKey(input.deviceId);
    const record = secretStore.approveDevice({ ...input, bindingHash, verifiedTargetKey });

    if (!peer || peer.offers.length === 0) {
      return record;
    }

    const envelope = secretStore.exportEncryptedGrant(input.secretRef, input.deviceId, bindingHash, peer.key);
    if (!envelope) {
      return record;
    }

    let deliveryState: 'delivered' | 'pending_peer' | 'delivery_failed';
    try {
      const res = await context.network.request(
        peer.offers,
        new Request('http://swarm.local/secret-grant/deliver', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ grant: envelope }),
        }),
      );
      if (res.ok) {
        deliveryState = 'delivered';
      } else if (res.status >= 400 && res.status < 500) {
        deliveryState = 'delivery_failed';
      } else {
        deliveryState = 'pending_peer';
      }
    } catch {
      deliveryState = 'pending_peer';
    }
    return secretStore.markGrantDelivery(input.secretRef, input.deviceId, record.grantId, deliveryState) ?? record;
  };

  const revokeSecretDevice = async (secretRef: string, deviceId: string): Promise<boolean> => {
    const res = secretStore.revokeDevice(secretRef, deviceId);
    if (!res.revoked) return false;
    if (res.grant) {
      await publishRevocationNotifications([res.grant]);
    }
    return true;
  };

  const exportEncryptedSecretGrant = async (
    secretRef: string,
    targetDeviceId: string,
  ): Promise<EncryptedSecretGrant | null> => {
    const linked = findProviderBySecretRef(secretRef);
    const expectedBindingHash = linked?.bindingHash ?? '';
    const peer = await resolveVerifiedPeerGrantOffers(targetDeviceId);
    return secretStore.exportEncryptedGrant(secretRef, targetDeviceId, expectedBindingHash, peer?.key ?? null);
  };

  const importEncryptedSecretGrant = async (grant: EncryptedSecretGrant): Promise<SecretMetadata> => {
    const linked = findProviderBySecretRef(grant.secretRef);
    if (linked && linked.credentialVersion > 0 && grant.credentialVersion !== linked.credentialVersion) {
      throw new Error('Encrypted secret grant credentialVersion mismatch');
    }
    const expectedBindingHash = expectedBindingHashForGrant(grant.secretRef, grant.credentialVersion);
    const metadata = secretStore.importEncryptedGrant(grant, expectedBindingHash);
    if (linked) {
      refreshMaterialized({
        writeDisk: false,
        changedSections: ['providers'],
        changedProviders: [linked.providerId],
      });
    }
    return metadata;
  };

  const syncSecretGrant = async (secretRef?: string): Promise<SecretGrantSyncResult> => {
    if (role === 'mobile') {
      return {
        ok: false,
        synced: [],
        denied: [],
        unavailable: secretRef ? [secretRef] : [],
        reason: 'mobile_cannot_receive_secrets',
      };
    }

    const targets: string[] = [];
    if (secretRef) {
      targets.push(secretRef);
    } else {
      const seen = new Set<string>();
      for (const provider of currentProviders.values()) {
        if (!provider.secretRef || seen.has(provider.secretRef)) continue;
        seen.add(provider.secretRef);
        const existing = secretStore.getRawLocal(provider.secretRef);
        if (!existing || (provider.credentialVersion > 0 && existing.credentialVersion !== provider.credentialVersion)) {
          targets.push(provider.secretRef);
        }
      }
    }

    if (targets.length === 0) {
      return { ok: true, synced: [], denied: [], unavailable: [] };
    }

    const allOffers = await syncSecretGrantOffers();
    const remoteByDevice = new Map<string, Offer[]>();
    for (const offer of allOffers) {
      if (offer.deviceId === context.network.self.deviceId) continue;
      if (offer.metadata?.role === 'mobile') continue;
      const list = remoteByDevice.get(offer.deviceId) ?? [];
      list.push(offer);
      remoteByDevice.set(offer.deviceId, list);
    }

    const synced: SecretMetadata[] = [];
    const denied: string[] = [];
    const unavailable: string[] = [];

    for (const ref of targets) {
      if (remoteByDevice.size === 0) {
        unavailable.push(ref);
        continue;
      }
      const linked = findProviderBySecretRef(ref);
      const bindingHash = linked && linked.credentialVersion > 0 ? linked.bindingHash : undefined;
      let imported: SecretMetadata | null = null;
      let sawDenied = false;

      for (const [peerDeviceId, peerOffers] of remoteByDevice) {
        try {
          const res = await context.network.request(
            peerOffers,
            new Request('http://swarm.local/secret-grant/fetch', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                secretRef: ref,
                ...(bindingHash ? { bindingHash } : {}),
              }),
            }),
          );
          if (res.status === 403) {
            sawDenied = true;
            continue;
          }
          if (!res.ok) continue;
          const payload = (await res.json()) as { grant?: EncryptedSecretGrant };
          if (!payload?.grant || payload.grant.issuerDeviceId !== peerDeviceId) continue;
          imported = await importEncryptedSecretGrant(payload.grant);
          break;
        } catch {
          // Try next peer offer.
        }
      }

      if (imported) {
        synced.push(imported);
      } else if (sawDenied) {
        denied.push(ref);
      } else {
        unavailable.push(ref);
      }
    }

    return {
      ok: synced.length > 0 || (denied.length === 0 && unavailable.length === 0),
      synced,
      denied,
      unavailable,
    };
  };

  const resolveProviderSecret = async (
    providerId: string,
    resolveOptions?: {
      readonly expectedBindingRevision?: string;
      readonly projectId?: string;
      readonly targetUrl?: string;
    },
  ): Promise<ResolvedProviderSecret | null> => {
    if (role === 'mobile') return null;
    const provider = getProvider(providerId, resolveOptions?.projectId);
    if (!provider || !provider.enabled || provider.suspended || !provider.localAuthorized) return null;
    if (!provider.secretRef) return null;
    if (
      resolveOptions?.expectedBindingRevision &&
      resolveOptions.expectedBindingRevision !== provider.bindingRevision
    ) {
      return null;
    }
    if (resolveOptions?.targetUrl && !urlMatchesApprovedBinding(provider.baseURL, resolveOptions.targetUrl)) {
      return null;
    }
    const auth = checkAuthorization({ action: 'use_secret', secretRef: provider.secretRef });
    if (!auth.allowed) return null;
    const raw = secretStore.getRawLocal(provider.secretRef);
    if (!raw) return null;
    if (provider.credentialVersion > 0 && raw.credentialVersion !== provider.credentialVersion) {
      return null;
    }
    if (raw.source === 'grant' && raw.bindingHash) {
      const providerDoc = lastValidDoc.providers[provider.providerId];
      const expectedHash = providerDoc
        ? computeProviderBindingHash(provider.providerId, providerDoc, raw.credentialVersion)
        : provider.bindingHash;
      if (raw.bindingHash !== expectedHash) {
        return null;
      }
    }
    return {
      providerId: provider.providerId,
      secretRef: provider.secretRef,
      credentialVersion: raw.credentialVersion,
      bindingRevision: provider.bindingRevision,
      value: raw.value,
    };
  };

  // Publish purpose-isolated secret grant exchange service on full nodes (verified via transport caller.principal & Tandem X25519 offer key).
  const unpublishSecretGrantService =
    role === 'full'
      ? context.network.publish(
          SECRET_GRANT_SERVICE,
          {
            protocolVersion: 2,
            role: 'full',
            deviceKeyAlg: secretStore.deviceIdentity.alg,
            devicePublicKey: secretStore.deviceIdentity.publicKeySpki,
            deviceKeyFingerprint: secretStore.deviceIdentity.fingerprint,
          },
          async (request, caller) => {
            const url = new URL(request.url);
            if (request.method.toUpperCase() !== 'POST') {
              return Response.json({ error: 'Method Not Allowed' }, { status: 405 });
            }
            let body: unknown;
            try {
              body = await request.json();
            } catch {
              return Response.json({ error: 'Invalid JSON' }, { status: 400 });
            }

            if (url.pathname === '/secret-grant/fetch') {
              if (!isPlainObject(body) || typeof body.secretRef !== 'string') {
                return Response.json({ error: 'secretRef required' }, { status: 400 });
              }
              const peer = await resolveVerifiedPeerGrantOffers(
                caller.principal.deviceId,
                caller.principal.instanceId,
              );
              const linked = findProviderBySecretRef(body.secretRef);
              const expectedBindingHash = linked?.bindingHash ?? '';
              const grant = secretStore.exportEncryptedGrant(
                body.secretRef,
                caller.principal.deviceId,
                expectedBindingHash,
                peer?.key ?? null,
              );
              if (!grant) {
                return Response.json({ error: 'Forbidden' }, { status: 403 });
              }
              if (typeof body.bindingHash === 'string' && body.bindingHash !== grant.bindingHash) {
                return Response.json({ error: 'Binding mismatch' }, { status: 409 });
              }
              secretStore.markGrantDelivery(body.secretRef, caller.principal.deviceId, grant.grantId, 'delivered');
              return Response.json({ grant });
            }

            if (url.pathname === '/secret-grant/deliver') {
              if (!isPlainObject(body) || !isPlainObject(body.grant)) {
                return Response.json({ error: 'grant is required' }, { status: 400 });
              }
              const grant = body.grant as unknown as EncryptedSecretGrant;
              if (grant.issuerDeviceId !== caller.principal.deviceId) {
                return Response.json({ error: 'Issuer principal mismatch' }, { status: 403 });
              }
              if (grant.targetDeviceId !== context.network.self.deviceId) {
                return Response.json({ error: 'Target device mismatch' }, { status: 403 });
              }
              try {
                const metadata = await importEncryptedSecretGrant(grant);
                return Response.json({
                  ok: true,
                  secretRef: metadata.secretRef,
                  credentialVersion: metadata.credentialVersion,
                  grantId: grant.grantId,
                });
              } catch (error) {
                return Response.json(
                  { error: error instanceof Error ? error.message : 'Failed to import secret grant' },
                  { status: 400 },
                );
              }
            }

            if (url.pathname === '/secret-grant/revoke') {
              if (!isPlainObject(body) || typeof body.secretRef !== 'string') {
                return Response.json({ error: 'secretRef required' }, { status: 400 });
              }
              const purged = secretStore.applyRevocation({
                secretRef: body.secretRef,
                issuerDeviceId: caller.principal.deviceId,
                ...(typeof body.grantId === 'string' ? { grantId: body.grantId } : {}),
                ...(typeof body.revokedAt === 'number' ? { revokedAt: body.revokedAt } : {}),
              });
              if (purged) {
                const linked = findProviderBySecretRef(body.secretRef);
                if (linked) {
                  refreshMaterialized({
                    writeDisk: false,
                    changedSections: ['providers'],
                    changedProviders: [linked.providerId],
                  });
                }
              }
              return Response.json({ ok: true, purged });
            }

            return Response.json({ error: 'Not Found' }, { status: 404 });
          },
        )
      : () => {};

  const handle: Handler = async (request) => {
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '');
    const method = request.method.toUpperCase();

    if (method === 'GET' && (pathname === '/api/yuri/swarm/config' || pathname === '/api/yuri/swarm/config/status')) await refreshInventory();
    if (method === 'GET' && pathname === '/api/yuri/swarm/config') {
      const projectId = url.searchParams.get('projectId') ?? undefined;
      return Response.json(getSnapshot(projectId));
    }
    if (method === 'GET' && pathname === '/api/yuri/swarm/config/status') {
      return Response.json(getStatus());
    }
    if (method === 'GET' && pathname === '/api/yuri/swarm/config/providers') {
      const projectId = url.searchParams.get('projectId') ?? undefined;
      return Response.json({ providers: listProviders(projectId) });
    }
    if (method === 'GET' && pathname === '/api/yuri/swarm/config/secrets') {
      return Response.json({ secrets: secretStore.list() });
    }
    if (method === 'GET' && pathname === '/api/yuri/swarm/config/secrets/device-key') {
      const id = secretStore.deviceIdentity;
      return Response.json({
        deviceId: id.deviceId,
        role: id.role,
        alg: id.alg,
        fingerprint: id.fingerprint,
      });
    }
    if (method === 'GET' && pathname === '/api/yuri/swarm/config/secrets/grants') {
      const secretRef = url.searchParams.get('secretRef') ?? undefined;
      return Response.json({ grants: secretStore.listGrants(secretRef) });
    }
    if ((method === 'POST' || method === 'PUT') && pathname === '/api/yuri/swarm/config/secrets') {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      if (!isPlainObject(body) || typeof body.secretRef !== 'string' || typeof body.value !== 'string') {
        return Response.json({ error: 'secretRef and value are required' }, { status: 400 });
      }
      try {
        const metadata = await putSecret({
          secretRef: body.secretRef,
          value: body.value,
          ...(typeof body.providerId === 'string' ? { providerId: body.providerId } : {}),
          ...(typeof body.purpose === 'string' ? { purpose: body.purpose } : {}),
          ...(Array.isArray(body.allowedDevices) ? { allowedDevices: body.allowedDevices.filter((x): x is string => typeof x === 'string') } : {}),
        });
        return Response.json(metadata);
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : 'Failed to store secret' }, { status: 400 });
      }
    }
    if (method === 'DELETE' && pathname.startsWith('/api/yuri/swarm/config/secrets/')) {
      const ref = decodeURIComponent(pathname.slice('/api/yuri/swarm/config/secrets/'.length));
      const deleted = await deleteSecret(ref);
      return Response.json({ deleted }, { status: deleted ? 200 : 404 });
    }
    if (method === 'POST' && pathname === '/api/yuri/swarm/config/secrets/grants') {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      if (!isPlainObject(body) || typeof body.secretRef !== 'string' || typeof body.deviceId !== 'string') {
        return Response.json({ error: 'secretRef and deviceId are required' }, { status: 400 });
      }
      for (const forbidden of FORBIDDEN_GRANT_KEY_FIELDS) {
        if (body[forbidden] !== undefined) {
          return Response.json(
            {
              code: 'DEVICE_KEY_SELF_REPORT_FORBIDDEN',
              error: 'UI cannot supply another device public key; target key is verified exclusively via Tandem SDK offers',
            },
            { status: 400 },
          );
        }
      }
      if (body.action === 'revoke') {
        const revoked = await revokeSecretDevice(body.secretRef, body.deviceId);
        return Response.json({ revoked });
      }
      try {
        const grant = await approveSecretDevice({
          secretRef: body.secretRef,
          deviceId: body.deviceId,
          ...(typeof body.bindingHash === 'string' ? { bindingHash: body.bindingHash } : {}),
          ...(typeof body.expiresAt === 'number' ? { expiresAt: body.expiresAt } : {}),
        });
        return Response.json({ grant });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : 'Failed to approve grant' }, { status: 400 });
      }
    }
    if (method === 'POST' && pathname === '/api/yuri/swarm/config/secrets/sync') {
      let body: unknown = {};
      const rawText = await request.text();
      if (rawText.trim()) {
        try {
          body = JSON.parse(rawText);
        } catch {
          return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
        }
      }
      if (!isPlainObject(body)) {
        return Response.json({ error: 'JSON object body required' }, { status: 400 });
      }
      const res = await syncSecretGrant(typeof body.secretRef === 'string' ? body.secretRef : undefined);
      return Response.json(res);
    }
    if (method === 'POST' && pathname === '/api/yuri/swarm/config/patch') {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return Response.json({ ok: false, error: { field: '$', code: 'INVALID_JSON', message: 'Invalid JSON body' } }, { status: 400 });
      }
      const res = await patch(body as ConfigPatchInput);
      const status = res.ok ? 200 : res.error?.code === 'REVISION_MISMATCH' ? 409 : 400;
      return Response.json(res, { status });
    }
    if (method === 'POST' && pathname === '/api/yuri/swarm/config/file/reconcile') {
      const res = await reconcileFile();
      return Response.json(res, { status: res.ok ? 200 : 422 });
    }
    if (method === 'GET' && pathname === '/api/yuri/swarm/config/conflicts') {
      return Response.json({ conflicts: currentConflicts });
    }
    if (method === 'POST' && pathname === '/api/yuri/swarm/config/conflicts/resolve') {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return Response.json({ ok: false, error: { field: '$', code: 'INVALID_JSON', message: 'Invalid JSON body' } }, { status: 400 });
      }
      const res = await resolveConflict(body as ResolveConflictInput);
      return Response.json(res, { status: res.ok ? 200 : 400 });
    }
    if (method === 'GET' && pathname === '/api/yuri/swarm/config/native-import/preview') {
      const directory = url.searchParams.get('directory');
      return Response.json(previewNativeImport(directory));
    }
    if (method === 'POST' && pathname === '/api/yuri/swarm/config/native-import/apply') {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return Response.json({ ok: false, error: { field: '$', code: 'INVALID_JSON', message: 'Invalid JSON body' } }, { status: 400 });
      }
      if (!isPlainObject(body) || !Array.isArray(body.itemIds) || typeof body.operationId !== 'string') {
        return Response.json({ ok: false, error: { field: '$', code: 'INVALID_IMPORT', message: 'itemIds and operationId are required' } }, { status: 400 });
      }
      const res = await applyNativeImport({
        itemIds: body.itemIds.filter((id): id is string => typeof id === 'string'),
        operationId: body.operationId,
        ...(typeof body.directory === 'string' ? { directory: body.directory } : {}),
      });
      return Response.json(res, { status: res.ok ? 200 : 400 });
    }
    if (method === 'GET' && pathname === '/api/yuri/swarm/config/plugins/methods') {
      const pluginId = url.searchParams.get('pluginId') ?? undefined;
      const version = url.searchParams.get('version') ?? undefined;
      const resourceRef = url.searchParams.get('resourceRef') ?? undefined;
      return Response.json({
        methods: distributedPlugins.listPluginMethods({
          ...(pluginId ? { pluginId } : {}),
          ...(version ? { version } : {}),
          ...(resourceRef ? { resourceRef } : {}),
        }),
      });
    }
    if (method === 'POST' && pathname === '/api/yuri/swarm/config/plugins/invoke') {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      if (!isPlainObject(body) || typeof body.pluginId !== 'string' || typeof body.method !== 'string' || !isPlainObject(body.input)) {
        return Response.json({ error: 'pluginId, method, and input object are required' }, { status: 400 });
      }
      const reply = await distributedPlugins.invokePluginMethod({
        pluginId: body.pluginId,
        method: body.method,
        input: body.input,
        ...(typeof body.version === 'string' ? { version: body.version } : {}),
        ...(typeof body.schemaDigest === 'string' ? { schemaDigest: body.schemaDigest } : {}),
        ...(typeof body.resourceRef === 'string' ? { resourceRef: body.resourceRef } : {}),
        ...(typeof body.callId === 'string' ? { callId: body.callId } : {}),
        ...(typeof body.expectedRevision === 'string' ? { expectedRevision: body.expectedRevision } : {}),
        ...(typeof body.cancelId === 'string' ? { cancelId: body.cancelId } : {}),
        ...(isPlainObject(body.callerGrant) ? { callerGrant: body.callerGrant as never } : {}),
        signal: request.signal,
      });
      return Response.json(reply, { status: reply.state === 'failed' ? 400 : 200 });
    }
    if (method === 'GET' && pathname.startsWith('/api/yuri/swarm/config/plugins/receipts/')) {
      const callId = decodeURIComponent(pathname.slice('/api/yuri/swarm/config/plugins/receipts/'.length));
      const executingInstance = url.searchParams.get('instance') ?? undefined;
      const receipt = await distributedPlugins.getPluginReceipt(callId, executingInstance);
      return Response.json({ receipt }, { status: receipt ? 200 : 404 });
    }
    if (method === 'POST' && pathname === '/api/yuri/swarm/config/plugins/cancel') {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      if (!isPlainObject(body) || (typeof body.callId !== 'string' && typeof body.cancelId !== 'string')) {
        return Response.json({ error: 'callId or cancelId is required' }, { status: 400 });
      }
      const cancelled = await distributedPlugins.cancelPluginCall(
        typeof body.callId === 'string' ? body.callId : '',
        typeof body.cancelId === 'string' ? body.cancelId : '',
        typeof body.executingInstance === 'string' ? body.executingInstance : undefined,
      );
      return Response.json({ cancelled });
    }
    return Response.json({ error: 'Not Found' }, { status: 404 });
  };

  const previewNativeImport = (directory: string | null = null) =>
    previewNativeOpenCodeImport(
      options.nativeConfigLocations ? options.nativeConfigLocations() : defaultConfigLocations(),
      directory,
      lastValidDoc,
    );

  const applyNativeImport = async (input: {
    readonly itemIds: readonly string[];
    readonly operationId: string;
    readonly directory?: string | null;
  }): Promise<ConfigPatchResult> => {
    const preview = previewNativeImport(input.directory ?? null);
    return applyNativeOpenCodeImport(input, preview, patch);
  };

  const bindPluginHost = (host: YuriPluginHostService): (() => void) => {
    if (boundPluginHost && boundPluginHost !== host) {
      unbindDistributedPluginHost?.();
      boundPluginHost.setSwarmConfig?.(null);
    }
    boundPluginHost = host;
    const unbindDist = distributedPlugins.bindPluginHost(host);
    unbindDistributedPluginHost = unbindDist;
    host.setSwarmConfig?.(feature);
    return () => {
      unbindDist();
      if (boundPluginHost === host) {
        unbindDistributedPluginHost = null;
        boundPluginHost = null;
        host.setSwarmConfig?.(null);
      }
    };
  };

  const feature: SwarmConfigFeature = {
    handle,
    configPath,
    async close() {
      if (closed) return;
      closed = true;
      unsubReplica();
      unpublishSecretGrantService();
      if (boundPluginHost) {
        const prevHost = boundPluginHost;
        boundPluginHost = null;
        unbindDistributedPluginHost = null;
        prevHost.setSwarmConfig?.(null);
      }
      distributedPlugins.close();
      fileWatcher?.close();
      fileWatcher = null;
      directFileWatcher?.close();
      directFileWatcher = null;
      clearTimeout(verifyReplacement);
      if (watchPollTimer) {
        clearInterval(watchPollTimer);
        watchPollTimer = null;
      }
      watchedFileId = null;
      listeners.clear();
    },
    getSnapshot,
    getStatus,
    patch,
    readRawFile,
    commitRawFile,
    reconcileFile,
    listConflicts: () => [...currentConflicts],
    resolveConflict,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    listProviders,
    getProvider,
    resolveProviderSecret,
    putSecret,
    deleteSecret,
    listSecrets: () => secretStore.list(),
    listSecretGrants: (secretRef?: string) => secretStore.listGrants(secretRef),
    approveSecretDevice,
    revokeSecretDevice,
    syncSecretGrant,
    getDeviceGrantIdentity: () => {
      const id = secretStore.deviceIdentity;
      return {
        deviceId: id.deviceId,
        role: id.role,
        alg: id.alg,
        fingerprint: id.fingerprint,
      };
    },
    exportEncryptedSecretGrant,
    importEncryptedSecretGrant,
    checkAuthorization,
    previewNativeImport,
    applyNativeImport,
    migrateFromOpenCode: (migrateOpts) =>
      ensureSwarmOpenCodeMigration(
        feature,
        options.nativeConfigLocations ? options.nativeConfigLocations() : defaultConfigLocations(),
        migrateOpts,
      ),
    bindPluginHost,
    listPluginMethods: distributedPlugins.listPluginMethods,
    invokePluginMethod: distributedPlugins.invokePluginMethod,
    getPluginReceipt: distributedPlugins.getPluginReceipt,
    cancelPluginCall: distributedPlugins.cancelPluginCall,
    fetchRemotePluginGui: distributedPlugins.fetchRemotePluginGui,
    refreshPluginOffers,
  };

  if (options.pluginHost) {
    bindPluginHost(options.pluginHost);
  }

  return feature;
}
