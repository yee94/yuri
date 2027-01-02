import type { Context, Feature, Handler } from '../contracts.ts';
import type { ConfigLocations } from '../../../plugins/config-files.ts';
import type { OpenCodeMigrationResult } from '../../../plugins/opencode-migration.ts';
import type { YuriPluginHostService } from '../../../plugins/plugin-host.ts';

export type DeviceRole = 'full' | 'mobile';

export interface LocalPolicy {
  readonly deniedPlugins?: readonly string[];
  readonly deniedProviders?: readonly string[];
  readonly allowedProjects?: readonly string[];
  readonly allowedSecrets?: readonly string[];
  readonly deniedGrants?: readonly string[];
  readonly maxPluginResultBytes?: number;
}

export interface SecretRefObject {
  readonly secretRef: string;
}

export interface ProviderConfig {
  readonly baseURL: string;
  readonly apiKey?: SecretRefObject;
  readonly enabled?: boolean;
  readonly probePath?: string;
  readonly serviceIdentity?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly options?: Readonly<Record<string, unknown>>;
}

export interface SharedPluginConfig {
  readonly package?: string;
  readonly localPath?: string;
  readonly version?: string;
  readonly digest?: string;
  readonly enabled?: boolean;
  readonly options?: Readonly<Record<string, unknown>>;
  readonly permissions?: readonly string[];
  readonly originInstance?: string;
}

export interface ProjectConfigOverride {
  readonly providers?: Record<string, ProviderConfig>;
  readonly plugins?: Record<string, SharedPluginConfig>;
  readonly agents?: Record<string, Record<string, unknown>>;
  readonly skills?: Record<string, Record<string, unknown>>;
  readonly commands?: Record<string, Record<string, unknown>>;
  readonly mcp?: Record<string, Record<string, unknown>>;
  readonly preferences?: Record<string, unknown>;
}

export interface YuriSharedConfigDocument {
  readonly version: 1;
  readonly providers: Record<string, ProviderConfig>;
  readonly plugins: Record<string, SharedPluginConfig>;
  readonly agents: Record<string, Record<string, unknown>>;
  readonly skills: Record<string, Record<string, unknown>>;
  readonly commands: Record<string, Record<string, unknown>>;
  readonly mcp: Record<string, Record<string, unknown>>;
  readonly preferences: Record<string, unknown>;
  readonly projects?: Record<string, ProjectConfigOverride>;
}

export interface ConfigValidationError {
  readonly field: string;
  readonly code: string;
  readonly message: string;
}

export interface ConfigConflictCandidate {
  readonly value: unknown;
  readonly updatedAt: number;
  readonly updatedBy: string;
  readonly revision: string;
}

export interface ConfigConflict {
  readonly key: string;
  readonly kind: 'provider' | 'plugin' | 'project' | 'other';
  readonly entityId: string;
  readonly reason: string;
  readonly suspended: boolean;
  readonly candidates: readonly ConfigConflictCandidate[];
}

export type ConfigSyncState = 'synced' | 'applying' | 'degraded' | 'conflict' | 'unavailable' | 'unconfigured';

export interface ConfigItemState {
  readonly id: string;
  readonly kind: 'provider' | 'plugin' | 'agent' | 'skill' | 'command' | 'mcp' | 'preference' | 'project';
  readonly syncConfirmed: boolean;
  readonly installed: boolean;
  readonly published: boolean;
  readonly suspended: boolean;
  readonly reason?: string;
}

export interface ConfigStatus {
  readonly desiredRevision: string;
  readonly appliedRevision: string;
  readonly state: ConfigSyncState;
  readonly reason?: string;
  readonly servingInstances: readonly string[];
  readonly pendingRebuild: boolean;
  readonly lastError?: ConfigValidationError;
  readonly conflicts: readonly ConfigConflict[];
  readonly items: readonly ConfigItemState[];
}

export interface ConfigPatchChanges {
  readonly providers?: Record<string, ProviderConfig | null>;
  readonly plugins?: Record<string, SharedPluginConfig | null>;
  readonly agents?: Record<string, Record<string, unknown> | null>;
  readonly skills?: Record<string, Record<string, unknown> | null>;
  readonly commands?: Record<string, Record<string, unknown> | null>;
  readonly mcp?: Record<string, Record<string, unknown> | null>;
  readonly preferences?: Record<string, unknown>;
  readonly localBindings?: Record<string, unknown>;
}

export interface ConfigPatchInput {
  readonly scope: 'shared' | 'project' | 'local';
  readonly projectId?: string;
  readonly baseRevision?: string;
  readonly operationId: string;
  readonly source?: 'ui' | 'file' | 'import' | 'sync' | 'repo';
  readonly changes: ConfigPatchChanges;
}

export interface ConfigPatchResult {
  readonly ok: boolean;
  readonly revision: string;
  readonly appliedRevision: string;
  readonly deduplicated: boolean;
  readonly status: ConfigStatus;
  readonly conflicts: readonly ConfigConflict[];
  readonly error?: ConfigValidationError;
}

export interface FileReconcileResult {
  readonly ok: boolean;
  readonly changed: boolean;
  readonly revision: string;
  readonly pendingRebuild: boolean;
  readonly error?: ConfigValidationError;
}

export interface ResolveConflictInput {
  readonly key: string;
  readonly resolution: 'keep_first' | 'keep_second' | 'disable' | 'custom';
  readonly value?: unknown;
  readonly operationId: string;
}

export interface ProviderBindingView {
  readonly providerId: string;
  readonly baseURL: string;
  readonly apiKey?: SecretRefObject;
  readonly secretRef: string | null;
  readonly credentialVersion: number;
  readonly bindingRevision: string;
  readonly bindingHash: string;
  readonly probePath?: string;
  readonly serviceIdentity?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly enabled: boolean;
  readonly suspended: boolean;
  readonly localAuthorized: boolean;
  readonly conflict?: ConfigConflict;
  readonly updatedAt: number;
}

export interface ResolvedProviderSecret {
  readonly providerId: string;
  readonly secretRef: string;
  readonly credentialVersion: number;
  readonly bindingRevision: string;
  readonly value: string;
}

export interface ConfigInvalidatedBinding {
  readonly providerId: string;
  readonly previousBindingRevision: string;
  readonly reason: 'address_changed' | 'identity_changed' | 'secret_rotated' | 'disabled' | 'revoked' | 'conflict';
}

export interface ConfigChangeEvent {
  readonly desiredRevision: string;
  readonly appliedRevision: string;
  readonly changedSections: readonly string[];
  readonly changedProviders: readonly string[];
  readonly changedPlugins: readonly string[];
  readonly invalidatedBindings: readonly ConfigInvalidatedBinding[];
}

export interface ConfigSnapshot {
  readonly desiredRevision: string;
  readonly appliedRevision: string;
  readonly config: YuriSharedConfigDocument;
  readonly localBindings: Readonly<Record<string, unknown>>;
  readonly conflicts: readonly ConfigConflict[];
  readonly status: ConfigStatus;
}

export interface PutSecretInput {
  readonly secretRef: string;
  readonly value: string;
  readonly providerId?: string;
  readonly purpose?: string;
  readonly allowedDevices?: readonly string[];
}

export interface SecretMetadata {
  readonly secretRef: string;
  readonly purpose: string;
  readonly credentialVersion: number;
  readonly hasLocalValue: boolean;
  readonly source?: 'local' | 'grant';
  readonly issuerDeviceId?: string;
  readonly grantId?: string;
  readonly authorizedDevices: readonly string[];
  readonly bindingHash?: string;
  readonly updatedAt: number;
}

export interface SecretDeviceGrantInput {
  readonly secretRef: string;
  readonly deviceId: string;
  readonly bindingRevision?: string;
  readonly bindingHash?: string;
  readonly expiresAt?: number;
}

export interface SecretGrantRecord {
  readonly grantId: string;
  readonly secretRef: string;
  readonly deviceId: string;
  readonly credentialVersion: number;
  readonly bindingHash: string;
  readonly approvedAt: number;
  readonly expiresAt?: number;
  readonly revoked: boolean;
  readonly revokedAt?: number;
  readonly targetKeyFingerprint?: string;
  readonly delivered?: boolean;
  readonly deliveryState?: 'delivered' | 'pending_peer' | 'delivery_failed';
}

export interface EncryptedSecretGrant {
  readonly version: 2;
  readonly grantId: string;
  readonly issuerDeviceId: string;
  readonly secretRef: string;
  readonly purpose: string;
  readonly targetDeviceId: string;
  readonly targetKeyFingerprint: string;
  readonly ephemeralPublicKey: string;
  readonly credentialVersion: number;
  readonly bindingHash: string;
  readonly issuedAt: number;
  readonly expiresAt?: number;
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
  readonly wrapKeyDigest: string;
}

export interface SecretGrantSyncResult {
  readonly ok: boolean;
  readonly synced: readonly SecretMetadata[];
  readonly denied: readonly string[];
  readonly unavailable: readonly string[];
  readonly reason?: string;
}

export interface AuthorizationCheck {
  readonly action: 'use_secret' | 'execute_project' | 'run_plugin';
  readonly secretRef?: string;
  readonly projectId?: string;
  readonly pluginId?: string;
  readonly requiredGrants?: readonly string[];
  readonly callerGrants?: readonly string[];
}

export interface AuthorizationDecision {
  readonly allowed: boolean;
  readonly reason?: string;
}

export interface NativeImportItem {
  readonly id: string;
  readonly kind: 'provider' | 'plugin' | 'mcp' | 'agent' | 'skill' | 'command';
  readonly sourcePath: string;
  readonly value: Record<string, unknown>;
  readonly strippedSecretFields: readonly string[];
  readonly duplicateOf?: string;
  readonly warnings: readonly string[];
}

export interface NativeImportPreview {
  readonly readonly: true;
  readonly sourceFiles: readonly string[];
  readonly items: readonly NativeImportItem[];
}

export interface NativeImportSelection {
  readonly itemIds: readonly string[];
  readonly operationId: string;
  readonly directory?: string | null;
}

export type PluginMethodPlacement = 'client' | 'runtime' | 'resource' | 'portable' | 'consumer';
export type PluginMethodEffects = 'read' | 'idempotent' | 'external' | 'unknown';

export interface PluginMethodDescriptor {
  readonly pluginId: string;
  readonly version: string;
  readonly method: string;
  readonly schemaDigest: string;
  readonly placement: PluginMethodPlacement;
  readonly effects: PluginMethodEffects;
  readonly requiredGrants: readonly string[];
  readonly description?: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
  readonly sensitive?: boolean;
  readonly sharedIdempotency?: boolean;
  readonly guiDigest?: string;
  readonly localOnly?: boolean;
}

export interface PluginMethodOffer {
  readonly method: PluginMethodDescriptor;
  readonly instance: string;
  readonly deviceId: string;
  readonly activeRevision: string;
  readonly resourceRef?: string;
  readonly expiresAt: number;
}

export interface PluginCallerGrant {
  readonly grantId: string;
  readonly grants: readonly string[];
  readonly expiresAt: number;
  readonly purpose?: string;
  readonly attemptId?: string;
}

export interface PluginMethodCall {
  readonly callId: string;
  readonly expectedRevision: string;
  readonly resourceRef?: string;
  readonly input: Record<string, unknown>;
  readonly callerGrant: PluginCallerGrant;
  readonly cancelId: string;
}

export interface PluginCallReceipt {
  readonly callId: string;
  readonly pluginId: string;
  readonly version: string;
  readonly method: string;
  readonly executingInstance: string;
  readonly state: 'accepted' | 'completed' | 'failed' | 'cancelled';
  readonly result?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
  readonly updatedAt: number;
}

export interface PluginMethodReply {
  readonly callId: string;
  readonly executingInstance: string;
  readonly state: 'completed' | 'failed' | 'cancelled' | 'unknown' | 'pending';
  readonly result?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
  readonly receipt?: PluginCallReceipt;
}

export interface UnifiedPluginMethod {
  readonly key: string;
  readonly descriptor: PluginMethodDescriptor;
  readonly servingInstances: readonly string[];
  readonly offers: readonly PluginMethodOffer[];
}

export interface PluginMethodFilter {
  readonly pluginId?: string;
  readonly version?: string;
  readonly placement?: PluginMethodPlacement;
  readonly resourceRef?: string;
  readonly callerGrants?: readonly string[];
}

export interface InvokePluginMethodInput {
  readonly pluginId: string;
  readonly version?: string;
  readonly method: string;
  readonly schemaDigest?: string;
  readonly input: Record<string, unknown>;
  readonly resourceRef?: string;
  readonly callId?: string;
  readonly expectedRevision?: string;
  readonly callerGrant?: PluginCallerGrant;
  readonly cancelId?: string;
  readonly signal?: AbortSignal;
}

export interface VerifiedPluginGuiBundle {
  readonly pluginId: string;
  readonly version: string;
  readonly digest: string;
  readonly code: string;
  readonly options: Readonly<Record<string, unknown>>;
  readonly executingInstance: string;
}

export interface PluginArtifactCheckResult {
  readonly ok: boolean;
  readonly installed: boolean;
  readonly version?: string;
  readonly digest?: string;
  readonly reason?: string;
}

export type PluginArtifactLoader = (
  pluginId: string,
  config: SharedPluginConfig,
) => Promise<PluginArtifactCheckResult> | PluginArtifactCheckResult;

export interface SwarmConfigOptions {
  readonly pluginInventory?: () => Promise<unknown>;
  readonly publishesModels?: (spec: string) => boolean;
  readonly role?: DeviceRole;
  readonly scope?: string;
  readonly configPath?: string;
  /** Enable fs.watch on yuri.jsonc (default: true for role === 'full', false for 'mobile'). */
  readonly watchFile?: boolean;
  /** Fallback stat interval for missed filesystem events, in ms (default 5000, 0 disables). */
  readonly watchPollIntervalMs?: number;
  readonly nativeConfigLocations?: () => ConfigLocations;
  readonly localPolicy?: () => LocalPolicy;
  readonly masterKey?: Uint8Array;
  readonly pluginHost?: YuriPluginHostService;
  readonly artifactLoader?: PluginArtifactLoader;
  readonly hasResource?: (resourceRef: string) => boolean;
  readonly ownedResources?: () => readonly string[];
  readonly now?: () => number;
}

export interface SwarmConfigFeature extends Feature {
  readonly handle: Handler;
  readonly close: () => Promise<void>;
  /** Absolute path of this space's `yuri.jsonc` file. */
  readonly configPath: string;

  readonly getSnapshot: (projectId?: string) => ConfigSnapshot;
  readonly getStatus: () => ConfigStatus;
  readonly patch: (input: ConfigPatchInput) => Promise<ConfigPatchResult>;
  readonly readRawFile: () => { readonly exists: boolean; readonly fileName: string; readonly path: string; readonly content: string };
  readonly commitRawFile: (content: string, operationId: string) => Promise<ConfigPatchResult>;
  readonly reconcileFile: () => Promise<FileReconcileResult>;
  readonly listConflicts: () => readonly ConfigConflict[];
  readonly resolveConflict: (input: ResolveConflictInput) => Promise<ConfigPatchResult>;
  readonly subscribe: (listener: (event: ConfigChangeEvent) => void) => () => void;

  readonly listProviders: (projectId?: string) => readonly ProviderBindingView[];
  readonly getProvider: (providerId: string, projectId?: string) => ProviderBindingView | null;
  readonly resolveProviderSecret: (
    providerId: string,
    options?: {
      readonly expectedBindingRevision?: string;
      readonly projectId?: string;
      readonly targetUrl?: string;
    },
  ) => Promise<ResolvedProviderSecret | null>;

  readonly putSecret: (input: PutSecretInput) => Promise<SecretMetadata>;
  readonly deleteSecret: (secretRef: string) => Promise<boolean>;
  readonly listSecrets: () => readonly SecretMetadata[];
  readonly listSecretGrants: (secretRef?: string) => readonly SecretGrantRecord[];
  readonly approveSecretDevice: (input: SecretDeviceGrantInput) => Promise<SecretGrantRecord>;
  readonly revokeSecretDevice: (secretRef: string, deviceId: string) => Promise<boolean>;
  readonly syncSecretGrant: (secretRef?: string) => Promise<SecretGrantSyncResult>;
  readonly getDeviceGrantIdentity: () => {
    readonly deviceId: string;
    readonly role: DeviceRole;
    readonly alg: 'x25519-spki' | null;
    readonly fingerprint: string | null;
  };
  readonly exportEncryptedSecretGrant: (secretRef: string, targetDeviceId: string) => Promise<EncryptedSecretGrant | null>;
  readonly importEncryptedSecretGrant: (grant: EncryptedSecretGrant) => Promise<SecretMetadata>;
  readonly checkAuthorization: (check: AuthorizationCheck) => AuthorizationDecision;

  readonly previewNativeImport: (directory?: string | null) => NativeImportPreview;
  readonly applyNativeImport: (input: NativeImportSelection) => Promise<ConfigPatchResult>;
  readonly migrateFromOpenCode?: (options?: { readonly localYuriConfigDir?: string }) => Promise<OpenCodeMigrationResult>;

  readonly bindPluginHost: (host: YuriPluginHostService) => () => void;
  readonly listPluginMethods: (filter?: PluginMethodFilter) => readonly UnifiedPluginMethod[];
  readonly invokePluginMethod: (call: InvokePluginMethodInput) => Promise<PluginMethodReply>;
  readonly getPluginReceipt: (callId: string, executingInstance?: string) => Promise<PluginCallReceipt | null>;
  readonly cancelPluginCall: (callId: string, cancelId: string, executingInstance?: string) => Promise<boolean>;
  readonly fetchRemotePluginGui: (pluginId: string, version: string, expectedDigest?: string) => Promise<VerifiedPluginGuiBundle | null>;
  readonly refreshPluginOffers: () => Promise<void>;
}

export type SwarmConfigContext = Context;
