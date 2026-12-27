import type { GatewayRouter, RouteTier } from '../../core/router.ts';
import type { SqliteDb } from '../../core/sqlite.ts';
import type { FileTool, HostFileInput } from '../remote-hosts/host-files.ts';
import { isEngine, type Engine } from '../../runtime/agent-turn.ts';
import type { ImageArtifact, InlineImage } from './images.ts';

export type DelegationEngine = 'opencode' | Engine;
// A remote Host can advertise ACP terminals that are absent from the Hub's launch configuration.
export const isDelegationEngine = (value: unknown): value is DelegationEngine => typeof value === 'string' &&
  (value === 'opencode' || isEngine(value) || /^acp-[a-z][a-z0-9-]{0,47}$/.test(value));

export type DelegationMode = 'coding-agent' | 'assistant';
export type DelegationStatus = 'pending' | 'running' | 'waiting_input' | 'completed' | 'failed' | 'cancelled';
export type DelegationParentKind = 'session' | 'assistant' | 'api';
export type DelegationWaitMode = 'async' | 'sync';

export const TERMINAL_DELEGATION_STATUSES: ReadonlyArray<DelegationStatus> = ['completed', 'failed', 'cancelled'];

export interface DelegationReport {
  readonly artifacts?: readonly ImageArtifact[];
  readonly artifactsUnavailable?: boolean;
  readonly pendingRequest?: import('../remote-hosts/session-wait.ts').SessionWaitPendingRequest;
  readonly reply: string;
  readonly messageID?: string;
  readonly error?: string;
  readonly durationMs: number;
  readonly truncated?: boolean;
}

export interface RemoteDelegationTarget {
  readonly hubId: string;
  readonly hostId: string;
  readonly instanceId: string;
}

export interface RemoteDelegationRecord {
  readonly id: string;
  readonly launchKey: string;
  readonly parentKind: DelegationParentKind;
  readonly parentId: string;
  readonly parentDirectory?: string;
  readonly hostId: string;
  readonly hostName: string;
  readonly hostAlias?: string;
  readonly target?: RemoteDelegationTarget;
  readonly mode: DelegationMode;
  readonly engine?: DelegationEngine;
  readonly directory?: string;
  readonly remoteSessionId?: string;
  readonly remoteAssistantId?: string;
  readonly remoteMessageId?: string;
  readonly title?: string;
  readonly prompt: string;
  readonly status: DelegationStatus;
  readonly report?: DelegationReport;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly stopOwed: boolean;
  readonly stopCount: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt?: number;
}

export interface DelegationCaller {
  readonly model?: DelegateInput['model'];
  readonly parentKind: DelegationParentKind;
  readonly parentId: string;
  readonly parentDirectory?: string;
}

export interface DelegateInput {
  readonly images?: readonly InlineImage[];
  /** Host reference: `self`, a saved hostId, an alias or a name. Optional for follow-ups (`delegationId`). */
  readonly host?: string;
  readonly prompt: string;
  readonly mode?: DelegationMode;
  readonly engine?: DelegationEngine;
  /** `async` (default) wakes the parent on settle; `sync` blocks until the delegation settles. */
  readonly wait?: DelegationWaitMode;
  readonly directory?: string;
  readonly title?: string;
  readonly model?: string | { readonly providerID: string; readonly modelID: string; readonly variant?: string };
  readonly assistantId?: string;
  /** Continue an existing delegation in the same remote session / assistant. */
  readonly delegationId?: string;
  /** Idempotency key; retrying with the same key returns the existing record. */
  readonly launchKey?: string;
}

export interface HostExecRequestInput {
  readonly host: string;
  readonly command: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export interface DelegationListFilter {
  readonly parentKind?: DelegationParentKind;
  readonly parentId?: string;
  readonly hostId?: string;
  readonly status?: DelegationStatus;
  readonly limit?: number;
}

export interface ListFleetOptions {
  readonly includeSelf?: boolean;
  /** Narrow to nodes the agent may `delegate` to or `exec` on. Default: everything except `off`. */
  readonly capability?: 'delegate' | 'exec';
}

export type AgentHostAccessLike = 'off' | 'read-only' | 'delegate' | 'full';

/** Structural subset of `FleetHostNode`. */
export interface FleetHostNodeLike {
  readonly id: string;
  readonly role: 'hub' | 'remote';
  readonly name: string;
  readonly source?: string;
  readonly state?: string;
  readonly available?: boolean;
  readonly instanceId?: string;
  readonly machine?: unknown;
  readonly annotations: {
    readonly alias?: string;
    readonly tags?: ReadonlyArray<string>;
    readonly description?: string;
    readonly agentAccess: AgentHostAccessLike;
    readonly defaultWorkdir?: string;
    readonly defaultModel?: string;
  };
  readonly projects?: ReadonlyArray<{ readonly id?: string; readonly path: string; readonly label?: string }>;
}

/** Structural subset of `FleetSnapshot`. */
export interface FleetSnapshotLike {
  readonly supported: boolean;
  readonly hubId: string;
  readonly self: FleetHostNodeLike;
  readonly hosts: ReadonlyArray<FleetHostNodeLike>;
}

/** Structural subset of the authority-fenced remote task lease. */
export interface RemoteTaskLeaseLike {
  readonly target: RemoteDelegationTarget;
  readonly request: (
    path: string,
    init?: RequestInit,
    options?: { readonly longRunning?: boolean },
  ) => Promise<Response>;
  readonly json: <T = Record<string, unknown>>(path: string, init?: RequestInit) => Promise<T>;
  readonly release: () => void;
}

/** Structural subset of `HostExecResult`. */
export interface HostExecResultLike {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly cwd: string;
}

export interface HostExecLocalInput {
  readonly command: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

type AnyAsyncFn = (...args: any[]) => Promise<any>;

/** OpenCode v2 SDK subset used for `host === 'self'` delegation. */
export interface LocalOpenCodeClientLike {
  readonly session: {
    readonly message?: { readonly get: AnyAsyncFn };
    readonly get?: AnyAsyncFn;
    readonly create: AnyAsyncFn;
    readonly prompt: AnyAsyncFn;
    readonly switchModel?: AnyAsyncFn;
    readonly interrupt: AnyAsyncFn;
    readonly active: AnyAsyncFn;
  };
  readonly message: {
    readonly list: AnyAsyncFn;
  };
}

export interface RemoteDelegationEvent {
  readonly type: string;
  readonly properties: Record<string, unknown>;
  readonly directory?: string;
  readonly persist?: boolean;
}

export interface RemoteDelegationPorts {
  readonly localEngines?: (directory?: string, signal?: AbortSignal, engine?: Engine) => Promise<unknown>;
  readonly observeSession?: (lease: RemoteTaskLeaseLike | undefined, sessionID: string, since: string | undefined, signal: AbortSignal) => Promise<import('../remote-hosts/session-wait.ts').SessionWaitSnapshot>;
  readonly catalog: (lease?: RemoteTaskLeaseLike, directory?: string, signal?: AbortSignal) => Promise<import('./models.ts').FleetCatalog>;
  readonly onWaitingInput?: (record: RemoteDelegationRecord) => Promise<void>;
  readonly db: SqliteDb;
  readonly getFleet: () => Promise<FleetSnapshotLike>;
  readonly resolveHost: (ref: string) => Promise<FleetHostNodeLike>;
  readonly acquireTask: (
    hostId: string,
    opts?: { readonly instanceId?: string; readonly signal?: AbortSignal },
  ) => Promise<RemoteTaskLeaseLike>;
  readonly runLocalExec: (input: HostExecLocalInput, signal?: AbortSignal) => Promise<HostExecResultLike>;
  readonly localOpenCodeClient?: () => LocalOpenCodeClientLike | null;
  /** Anti-loop: true when the session was itself created by a remote delegation. */
  readonly isDelegatedSession?: (sessionID: string) => Promise<boolean>;
  readonly publishEvent?: (event: RemoteDelegationEvent) => void;
  /** Wake the parent Session / Assistant after an asynchronous delegation reaches `completed` or `failed`. */
  readonly onDelegationSettled?: (record: RemoteDelegationRecord) => Promise<void> | void;
  /** Fallback poll interval for old remotes and transient retries. Default 2500ms. */
  readonly pollIntervalMs?: number;
  /** Per-request `/api/yuri/sessions/:id/wait` chunk. Default 25000ms. */
  readonly waitChunkMs?: number;
  /** Upper bound for `wait: 'sync'`. Default 600000ms. */
  readonly syncTimeoutMs?: number;
}

export interface RemoteDelegationService {
  listModels(host: string, directory?: string, signal?: AbortSignal): Promise<{
    host: FleetHostNodeLike;
    models: string[];
    defaultModel?: string;
    engines: import('./models.ts').FleetEngine[];
    openCodeCatalogUnavailable?: boolean;
  }>;
  delegate(input: DelegateInput, caller: DelegationCaller, signal?: AbortSignal): Promise<RemoteDelegationRecord>;
  execOnHost(input: HostExecRequestInput, caller: DelegationCaller, signal?: AbortSignal): Promise<HostExecResultLike>;
  fileOnHost(tool: FileTool, input: HostFileInput, caller: DelegationCaller, signal?: AbortSignal): Promise<unknown>;
  cancel(delegationId: string): Promise<RemoteDelegationRecord>;
  get(delegationId: string): RemoteDelegationRecord | undefined;
  list(filter?: DelegationListFilter): ReadonlyArray<RemoteDelegationRecord>;
  listFleet(options?: ListFleetOptions): Promise<ReadonlyArray<FleetHostNodeLike>>;
  register(router: GatewayRouter, tier?: RouteTier): void;
  /** Re-attach followers for open delegations and owed stops. Returns the number of followers started. */
  recover(): number;
  close(): Promise<void>;
}
