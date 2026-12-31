import type { SqliteDb } from '../../../core/sqlite.ts';
import type { FleetSkillAdapter, FleetSkillCaller } from '../../gui-customization/fleet.ts';
import type {
  AgentHostAccess,
  FleetHostNode,
  HostAnnotations,
  HostFleetCapabilities,
  MachineProfile,
} from '../../remote-hosts/fleet-types.ts';
import type { FileTool, HostFileInput } from '../../remote-hosts/host-files.ts';
import type {
  HostExecLocalInput,
  HostExecResultLike,
  RemoteDelegationRecord,
  RemoteDelegationService,
} from '../../remote-delegation/types.ts';
import type { Feature, Handler, Offer } from '../contracts.ts';

export type FleetOperation =
  | 'profile'
  | 'delegate'
  | 'status'
  | 'cancel'
  | 'read'
  | 'write'
  | 'edit'
  | 'grep'
  | 'exec';

export interface FleetLocalSelfProfile {
  readonly name?: string;
  readonly version?: string;
  readonly machine?: MachineProfile;
  readonly fleetCapabilities?: HostFleetCapabilities;
  readonly annotations?: HostAnnotations;
  readonly projects?: ReadonlyArray<{ readonly id: string; readonly path: string; readonly label?: string }>;
}

export interface FleetLocalDelegation {
  readonly delegate: RemoteDelegationService['delegate'];
  readonly get: RemoteDelegationService['get'];
  readonly list: RemoteDelegationService['list'];
  readonly cancel: RemoteDelegationService['cancel'];
}

export interface SwarmFleetOptions {
  readonly deviceProfile?: (deviceId: string) => Pick<import('../permissions.ts').DeviceProfile, 'name' | 'description'> | null | undefined;
  /** Local display name fallback when getSelfProfile() does not supply one. */
  readonly selfName?: string;
  /** Local gateway version advertised in profile. */
  readonly version?: string;
  /** Local machine profile, annotations and local projects (no legacy remote host list). */
  readonly getSelfProfile?: () => Promise<FleetLocalSelfProfile> | FleetLocalSelfProfile;
  /** Authoritative local self access level; defaults to getSelfProfile().annotations.agentAccess or fail-closed 'off'. */
  readonly getSelfAccess?: () => AgentHostAccess | Promise<AgentHostAccess>;
  /** Local connected model IDs for self model discovery and /api/yuri/host/profile?includeModels=1. */
  readonly listLocalModels?: (directory?: string, signal?: AbortSignal) => Promise<readonly string[]>;
  /** Local shell execution runner; defaults to remote-hosts/host-exec.ts runHostExec. */
  readonly runLocalExec?: (input: HostExecLocalInput, signal?: AbortSignal) => Promise<HostExecResultLike>;
  /** Local file tool runner; defaults to remote-hosts/host-files.ts runHostFile. */
  readonly runLocalFile?: (tool: FileTool, input: HostFileInput, signal?: AbortSignal) => Promise<unknown>;
  /** Local delegation engine for host: 'self' (both local callers and inbound swarm peer callers). */
  readonly localDelegation?: FleetLocalDelegation;
  /** Anti-loop guard: returns true if the local session was created by a remote delegation. */
  readonly isDelegatedSession?: (sessionID: string) => Promise<boolean>;
  /** Resolves default model from a local session/assistant caller for coding-agent delegation. */
  readonly resolveCallerModel?: (
    caller: FleetSkillCaller,
    signal?: AbortSignal,
  ) => Promise<FleetSkillCaller['model'] | undefined>;
  /** Async wake-up callback when a swarm delegation settles. */
  readonly onDelegationSettled?: (record: RemoteDelegationRecord) => Promise<void> | void;
  /** Async wake-up callback when a swarm delegation enters waiting_input. */
  readonly onWaitingInput?: (record: RemoteDelegationRecord) => Promise<void> | void;
  /** Optional SQLite DB for persisting client-side swarm delegation tracking mappings. */
  readonly db?: SqliteDb;
  /** Poll interval in ms for async swarm delegation followers. Default 2500. */
  readonly pollIntervalMs?: number;
  /** Timeout in ms for peer /api/yuri/host/profile discovery probes. Default 5000. */
  readonly profileTimeoutMs?: number;
  /** Clock injection for testing. Default Date.now. */
  readonly now?: () => number;
}

export interface SwarmFleetAdapter extends FleetSkillAdapter {
  readonly formatFleetContext: () => Promise<string>;
}

export interface SwarmFleet extends SwarmFleetAdapter, Feature {
  readonly adapter: SwarmFleetAdapter;
  readonly handle: Handler;
  close(): Promise<void>;
}

export interface RemoteHostProfilePayload {
  readonly deviceId: string;
  readonly instanceId: string;
  readonly name: string;
  readonly version?: string;
  readonly machine?: MachineProfile;
  readonly fleetCapabilities?: HostFleetCapabilities;
  readonly annotations: HostAnnotations;
  readonly projects: ReadonlyArray<{ readonly id: string; readonly path: string; readonly label?: string }>;
  readonly models?: ReadonlyArray<string>;
  readonly defaultModel?: string;
}

export interface DiscoveredSwarmPeer {
  readonly deviceId: string;
  readonly instanceId: string;
  readonly offers: readonly Offer[];
  readonly node: FleetHostNode;
}
