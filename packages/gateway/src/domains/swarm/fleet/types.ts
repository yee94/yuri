import type { SqliteDb } from '../../../core/sqlite.ts';
import type { FleetSkillAdapter, FleetSkillCaller } from '../../gui-customization/fleet.ts';
import type {
  AgentHostAccess,
  FleetHostNode,
  FleetSnapshot,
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

export interface FleetLocalDelegation {
  readonly delegate: RemoteDelegationService['delegate'];
  readonly get: RemoteDelegationService['get'];
  readonly list: RemoteDelegationService['list'];
  readonly cancel: RemoteDelegationService['cancel'];
}

export interface SwarmFleetOptions {
  /** Existing FleetSkillAdapter to decorate; when omitted, only swarm peers are served. */
  readonly base?: FleetSkillAdapter & { readonly formatFleetContext?: () => Promise<string> | string };
  /** Local gateway hubId used for deduplication against remote-hosts and profile publication. */
  readonly hubId?: string;
  /** Local display name advertised in metadata/profile fallback. */
  readonly selfName?: string;
  /** Local gateway version advertised in profile. */
  readonly version?: string;
  /** Full local FleetSnapshot (including agentAccess='off' entries) for deduplication and profile. */
  readonly getLocalFleet?: () => Promise<FleetSnapshot>;
  /** Authoritative local self access level; defaults to getLocalFleet().self.annotations.agentAccess or fail-closed 'off'. */
  readonly getSelfAccess?: () => AgentHostAccess | Promise<AgentHostAccess>;
  /** Local connected model IDs for /api/yuri/host/profile?includeModels=1. */
  readonly listLocalModels?: (directory?: string, signal?: AbortSignal) => Promise<readonly string[]>;
  /** Local shell execution runner; defaults to remote-hosts/host-exec.ts runHostExec. */
  readonly runLocalExec?: (input: HostExecLocalInput, signal?: AbortSignal) => Promise<HostExecResultLike>;
  /** Local file tool runner; defaults to remote-hosts/host-files.ts runHostFile. */
  readonly runLocalFile?: (tool: FileTool, input: HostFileInput, signal?: AbortSignal) => Promise<unknown>;
  /** Local delegation engine; host handler strictly binds calls to host: 'self'. */
  readonly localDelegation?: FleetLocalDelegation;
  /** Anti-loop guard: returns true if the local session was created by a remote delegation. */
  readonly isDelegatedSession?: (sessionID: string) => Promise<boolean>;
  /** Resolves default model from a local session/assistant caller for cross-machine coding-agent delegation. */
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
  readonly hubId?: string;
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
  readonly hubId?: string;
  readonly offers: readonly Offer[];
  readonly node: FleetHostNode;
}
